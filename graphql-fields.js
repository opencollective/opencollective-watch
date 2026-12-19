// /graphql/fields: one row per field of the API's GraphQL v2 schema, with how
// many requests asked for it, when and by whom, to find the ones nobody uses.
// /graphql/v2 can't tell: it drops the queries that are rarely sent. The
// fields of a schema are a known list, so here all of them are kept, those
// never asked for included.
const { app, lib, util } = require('@hyperwatch/hyperwatch');
const html = require('@hyperwatch/hyperwatch/src/app/html');
const { Speed } = require('@hyperwatch/hyperwatch/src/lib/speed');
const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');

const graphql = require('graphql');

const NAME = 'graphql/fields';

// The v2 schema of the deployed API, written by scripts/graphql-schema.js
const SCHEMA_FILE = path.join(__dirname, 'graphql-schema-v2.graphql');

// The row of the fields that the API accepted but the schema file doesn't
// have: it's older than the API, run scripts/graphql-schema.js
const NOT_IN_SCHEMA = '(not in schema)';

// Parsed queries kept at most, the oldest dropped first
const MAX_PARSED_QUERIES = 5000;

// The types a field is counted on: the interfaces that declare it first
// (Account.slug for Collective.slug), or else its own type
function declaringTypes(type, fieldName) {
  const parents = type
    .getInterfaces()
    .filter((parent) => parent.getFields()[fieldName]);
  return parents.length
    ? [
        ...new Set(
          parents.flatMap((parent) => declaringTypes(parent, fieldName)),
        ),
      ]
    : [type];
}

// Every field of the schema: `Type.field` → { kind, deprecated }
function listFields(schema) {
  const fields = new Map();
  const kinds = new Map([
    [schema.getQueryType(), 'query'],
    [schema.getMutationType(), 'mutation'],
  ]);
  for (const type of Object.values(schema.getTypeMap())) {
    if (
      type.name.startsWith('__') ||
      !(graphql.isObjectType(type) || graphql.isInterfaceType(type))
    ) {
      continue;
    }
    for (const field of Object.values(type.getFields())) {
      if (declaringTypes(type, field.name)[0] === type) {
        fields.set(`${type.name}.${field.name}`, {
          kind: kinds.get(type) || 'field',
          deprecated: Boolean(field.deprecationReason),
        });
      }
    }
  }
  return fields;
}

// fields(query): the fields a query asks for, each once, whatever its
// directives (@include, @skip) and, when it holds several operations, all of
// them. Empty when it can't be parsed.
function createQueryReader(schema) {
  const parsed = new Map();

  const read = (query) => {
    let document;
    try {
      document = graphql.parse(query, { noLocation: true });
    } catch {
      return [];
    }
    const found = new Set();
    const typeInfo = new graphql.TypeInfo(schema);
    graphql.visit(
      document,
      graphql.visitWithTypeInfo(typeInfo, {
        Field(node) {
          if (node.name.value.startsWith('__')) {
            return;
          }
          const type = typeInfo.getParentType();
          // Introspection (__schema { types { name } })
          if (type && type.name.startsWith('__')) {
            return;
          }
          if (!type || !typeInfo.getFieldDef()) {
            found.add(NOT_IN_SCHEMA);
            return;
          }
          for (const owner of declaringTypes(type, node.name.value)) {
            found.add(`${owner.name}.${node.name.value}`);
          }
        },
      }),
    );
    return [...found];
  };

  return (query) => {
    const key = util.md5(query);
    let fields = parsed.get(key);
    if (!fields) {
      fields = read(query);
      if (parsed.size >= MAX_PARSED_QUERIES) {
        parsed.delete(parsed.keys().next().value);
      }
      parsed.set(key, fields);
    }
    return fields;
  };
}

// An aggregator that starts with an entry per field, and keeps them all
class FieldAggregator extends lib.aggregator.Aggregator {
  constructor(fields) {
    super();
    this.fields = fields;
    this.gcSize = Infinity;
    this.sorters.total = (entry) => entry.get('total') || 0;
    this.setIdentifier((log) => log.get('graphqlField'));
    this.setEnricher((entry, log) => {
      // Who asked for it last. Not the address of clients without an
      // identity: entries are kept for good
      for (const field of ['identity', 'agent']) {
        entry = log.has(field)
          ? entry.set(field, log.get(field))
          : entry.delete(field);
      }
      return entry
        .set('total', (entry.get('total') || 0) + 1)
        .set('since', entry.get('since') || new Date().toISOString())
        .set('lastQuery', log.getIn(['graphql', 'hash']) || '');
    });
    this.reset();
  }

  reset() {
    super.reset();
    const since = new Date().toISOString();
    // As dump() gives them: no hit yet
    const speed = {
      // eslint-disable-next-line camelcase
      per_minute: new Speed(60, 15).toJSON(),
      // eslint-disable-next-line camelcase
      per_hour: new Speed(3600, 24).toJSON(),
    };
    super.load(
      [...this.fields.keys()].map((identifier) => ({
        id: util.md5(identifier),
        identifier,
        speed,
        total: 0,
        since,
      })),
    );
  }

  // Saved entries, without the fields removed from the schema since. The ones
  // added since keep their new entry
  load(data) {
    super.load(
      data.filter(
        ({ identifier }) =>
          this.fields.has(identifier) || identifier === NOT_IN_SCHEMA,
      ),
    );
  }
}

// The filters of the page, JSON and CSV: parameter → value → what it keeps
const FILTERS = {
  kind: {
    query: (entry, field) => field.kind === 'query',
    mutation: (entry, field) => field.kind === 'mutation',
    field: (entry, field) => field.kind === 'field',
  },
  seen: {
    yes: (entry) => entry.get('total') > 0,
    no: (entry) => !entry.get('total'),
  },
  deprecated: {
    yes: (entry, field) => field.deprecated,
    no: (entry, field) => !field.deprecated,
  },
};

// The links of each filter, in the order of the page: value → text
const FILTER_LINKS = {
  kind: { '': 'All', query: 'Queries', mutation: 'Mutations', field: 'Fields' },
  seen: { '': 'All', yes: 'Seen', no: 'Not seen' },
  deprecated: { '': 'All', yes: 'Deprecated', no: 'Not deprecated' },
};

const NO_FIELD = { kind: '', deprecated: false };

// The entries a request asks for: its filters, and ?q= in the field's name
function requestFilter(query, fields) {
  const filters = Object.entries(FILTERS)
    .map(
      ([name, values]) =>
        Object.hasOwn(values, String(query[name])) && values[query[name]],
    )
    .filter(Boolean);
  const text = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
  return (entry) => {
    const identifier = entry.get('identifier');
    const field = fields.get(identifier) || NO_FIELD;
    return (
      filters.every((filter) => filter(entry, field)) &&
      identifier.toLowerCase().includes(text)
    );
  };
}

function createFormatter(fields) {
  const { formats, colors } = lib.aggregator.defaultFormatter;
  const agent = formats.find(([key]) => key === 'agent');
  const formatter = new lib.formatter.Formatter();
  formatter.setFormats([
    ['field', (entry) => entry.get('identifier')],
    ['kind', (entry) => (fields.get(entry.get('identifier')) || NO_FIELD).kind],
    [
      'deprecated',
      (entry) =>
        (fields.get(entry.get('identifier')) || NO_FIELD).deprecated
          ? 'deprecated'
          : '',
    ],
    ['total', (entry) => entry.get('total') || 0],
    ['count15m', (entry) => util.aggregateCount(entry, 'per_minute')],
    ['count24h', (entry) => util.aggregateCount(entry, 'per_hour')],
    ['lastSeen', lib.aggregator.lastSeen],
    [
      'lastAgent',
      (entry, output) =>
        agent && entry.has('agent') ? agent[1](entry, output) : '',
    ],
    [
      'lastIdentity',
      (entry, output) => {
        const identity = entry.get('identity') || '';
        return identity && output === 'html'
          ? util.safeHtml(html.logsLink('identity', identity))
          : identity;
      },
    ],
    // The query that asked for it last, linked to its page (while
    // /graphql/v2 holds it)
    [
      'lastQuery',
      (entry, output) => {
        const hash = entry.get('lastQuery') || '';
        return hash && output === 'html'
          ? util.safeHtml(`<a href="graphql/v2/${hash}">${hash}</a>`)
          : hash;
      },
    ],
    // When its count started: the first start with this page, or with a
    // schema that has the field
    [
      'since',
      (entry, output) =>
        output === 'html'
          ? (entry.get('since') || '').slice(0, 10)
          : entry.get('since') || '',
    ],
  ]);
  formatter.colors.lastIdentity = colors.identity;
  formatter.colors.lastAgent = colors.agent;
  return formatter;
}

// The page: Hyperwatch's table of an aggregator, with the filters above it
function renderPage(req, aggregator, matches) {
  const href = (changes) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...req.query, ...changes })) {
      if (typeof value === 'string' && value) {
        query.set(key, value);
      }
    }
    const search = query.toString();
    return util.escapeHtml(search ? `${NAME}?${search}` : NAME);
  };
  const link = (changes, text) => `<a href="${href(changes)}">${text}</a>`;
  const separator = (text) => `<span class="grey"> ${text} </span>`;

  const switches = Object.entries(FILTER_LINKS).map(([name, values]) => {
    const current = Object.hasOwn(values, String(req.query[name]))
      ? req.query[name]
      : '';
    return Object.entries(values)
      .map(([value, text]) =>
        value === current
          ? `<strong>${text}</strong>`
          : link({ [name]: value }, text),
      )
      .join(separator('·'));
  });

  const sort = Object.hasOwn(aggregator.sorters, String(req.query.sort))
    ? req.query.sort
    : 'total';
  const entries = aggregator.entries
    .valueSeq()
    .filter(matches)
    .toArray()
    .map((entry) => [aggregator.sorters[sort](entry) || 0, entry])
    .sort(
      ([a, entryA], [b, entryB]) =>
        b - a ||
        entryA.get('identifier').localeCompare(entryB.get('identifier')),
    )
    .map(([, entry]) => entry);

  const limit = Math.floor(Number(req.query.limit)) || 100;
  const shown = entries.slice(0, Math.max(1, limit));
  const inSchema = entries.filter(
    (entry) => entry.get('identifier') !== NOT_IN_SCHEMA,
  );
  const seen = inSchema.filter((entry) => entry.get('total') > 0).length;
  const since = entries.map((entry) => entry.get('since')).sort()[0];
  const summary = entries.length
    ? [
        `${seen} of ${inSchema.length} seen since ${since.slice(0, 10)}`,
        shown.length < entries.length &&
          `first ${shown.length} shown, ${link({ limit: String(entries.length) }, 'show all')}`,
      ]
        .filter(Boolean)
        .join(separator('·'))
    : 'No field matches.';

  const heading = (column) => {
    const sorter = column === 'lastSeen' ? 'latest' : column;
    return aggregator.sorters[sorter]
      ? link({ sort: sorter }, sorter === sort ? `${column} ▾` : column)
      : column;
  };
  return html.page(
    req,
    { title: NAME },
    [
      `<p>${switches.join(separator('|'))}</p>`,
      `<p class="grey">${summary}</p>`,
      util.formatTable(
        shown.map((entry) => aggregator.formatter.formatObject(entry, 'html')),
        { heading },
      ),
    ].join(''),
  );
}

// Serves /graphql/fields, counting the requests of `node` (GraphQL v2 logs,
// with their graphql.hash)
function registerFields(node) {
  const schema = graphql.buildSchema(fs.readFileSync(SCHEMA_FILE, 'utf8'), {
    assumeValid: true,
  });
  const fields = listFields(schema);
  const queryFields = createQueryReader(schema);
  const aggregator = new FieldAggregator(fields);
  aggregator.setFormatter(createFormatter(fields));

  node.map((log) => {
    const query = log.getIn(['graphql', 'query']);
    // The API answers 400 to the queries it rejects (unknown field, too
    // expensive…): nothing was read
    if (
      typeof query === 'string' &&
      log.getIn(['response', 'status']) !== 400
    ) {
      for (const field of queryFields(query)) {
        aggregator.processLog(log.set('graphqlField', field));
      }
    }
    return log;
  }, `${NAME} aggregator`);

  // Before registerAggregator(), which serves the JSON and CSV: it reads the
  // entries with getData(), which doesn't know the request (as registerSearch
  // in graphql.js)
  const requests = new AsyncLocalStorage();
  const getData = aggregator.getData.bind(aggregator);
  aggregator.getData = (options) =>
    getData({ ...options, filter: requests.getStore() });
  app.api.get(`/${NAME}{.:format}`, (req, res, next) => {
    const matches = requestFilter(req.query, fields);
    if (req.params.format || req.query.raw) {
      return requests.run(matches, next);
    }
    res.send(renderPage(req, aggregator, matches));
  });

  app.api.registerAggregator(NAME, aggregator, {
    nav: { group: 'graphql', label: 'fields' },
  });
}

module.exports = { registerFields };
