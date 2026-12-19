const { app, lib, util } = require('@hyperwatch/hyperwatch');
const html = require('@hyperwatch/hyperwatch/src/app/html');
const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');

const { pick } = require('lodash');

const { registerFields } = require('./graphql-fields');
const { registerSlowNodes } = require('./slow');

// API nodes: the GraphQL ones are shared by the api config (below main) and
// the merged one (below the api node, see all.js)

// Splits API calls by the oc-application header: frontend, images, rest, pdf,
// contributors-svg and other, the clients calling the API directly
const APPLICATIONS = ['frontend', 'images', 'rest', 'pdf', 'contributors-svg'];

const getApplication = (log) =>
  log.getIn(['request', 'headers', 'oc-application']);

function registerApplicationNodes(parent) {
  for (const application of APPLICATIONS) {
    parent
      .filter(
        (log) => getApplication(log) === application,
        `oc-application = ${application}`,
      )
      .registerNode(application);
  }
  parent
    .filter(
      (log) => !APPLICATIONS.includes(getApplication(log)),
      'other oc-application',
    )
    .registerNode('other');
}

// GraphQL formatter

// The variables shown in the logs
const VARIABLES_SHOWN = [
  'id',
  'slug',
  'accountSlug',
  'collectiveSlug',
  'CollectiveSlug',
  'CollectiveId',
  'legacyExpenseId',
  'tierId',
  'term',
  'type',
  'role',
  'tierSlug',
  'TierId',
  'limit',
  'offset',
  'action',
  'reference',
];

// The operation's name: the one the client sends, or else the one in the
// query, when it holds a single named operation (`query AccountBySlug(…)`)
function getOperationName(graphql) {
  const sent = graphql && graphql.get('operationName');
  if (sent) {
    return sent;
  }
  const query = graphql && graphql.get('query');
  if (typeof query !== 'string') {
    return null;
  }
  // The definitions at the top level: braces outside comments and strings
  const text = query.replace(/#[^\n]*|"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g, ' ');
  const names = [];
  let depth = 0;
  const definition =
    /^\s*(query|mutation|subscription)\b\s*([_A-Za-z][_0-9A-Za-z]*)?/;
  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && (i === 0 || text[i - 1] === '}')) {
      const match = definition.exec(text.slice(i));
      if (match) {
        names.push(match[2] || null);
      }
    }
    if (text[i] === '{') {
      depth++;
    } else if (text[i] === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  return names.length === 1 ? names[0] : null;
}

// The variables of a request that the logs show (VARIABLES_SHOWN), as JSON
function shownVariables(graphql) {
  // Missing, or null when the client sends "variables": null
  const variables = (graphql && graphql.get('variables')) || {};
  return JSON.stringify(
    pick(variables.toJS ? variables.toJS() : variables, VARIABLES_SHOWN),
  );
}

const formatRequest = (log) => {
  if (!log.has('graphql')) {
    return lib.formatter.request(log);
  }

  const hash = log.getIn(['graphql', 'hash']);
  const operationName = getOperationName(log.get('graphql'));

  return [
    hash,
    operationName,
    shownVariables(log.get('graphql')),
    log.hasIn(['graphql', 'servedFromCache']) ? 'HIT' : 'MISS',
  ]
    .filter(Boolean)
    .join(' ');
};

// Where our services define each query, by hash: graphql-index.json, written
// by scripts/graphql-index.js. Without the file, operations aren't linked.
const INDEX_FILE = path.join(__dirname, 'graphql-index.json');

function loadIndex() {
  try {
    return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Can't read ${INDEX_FILE}: ${error.message}`);
    }
    return { services: {}, queries: {} };
  }
}

// Queries our code defines are colored like identities (magenta)
const RECOGNIZED_COLOR = lib.aggregator.defaultFormatter.colors.identity;

const definitionUrl = (index, def) => {
  const repo = index.services[def.service] && index.services[def.service].repo;
  return repo
    ? `https://github.com/${repo}/blob/${def.commit}/${def.file}#L${def.line}-L${def.endLine}`
    : null;
};

// GraphQL aggregator

// The start of a query on one line, without comments or the values written in
// it (string literals can hold anything a client sends), except slugs: the
// arguments named like the slug variables shown in the logs, e.g.
// `query { account(slug: "babel") { id name …`
const QUERY_START_LENGTH = 60;
const SLUG_ARGUMENTS = VARIABLES_SHOWN.filter((name) => /slug/i.test(name));
// String literals (with the slug argument before them, if any) and comments,
// in one pass: a # inside a string isn't a comment, a " inside a comment
// isn't a string
const LITERAL_OR_COMMENT = new RegExp(
  `(\\b(?:${SLUG_ARGUMENTS.join('|')})\\s*:\\s*)?("""[\\s\\S]*?"""|"(?:[^"\\\\]|\\\\.)*")|#[^\\n]*`,
  'g',
);
// A query without the values written in it, but slugs. `comment` replaces
// each comment, kept by default.
const maskLiterals = (query, comment) =>
  query.replace(LITERAL_OR_COMMENT, (match, slugArgument, literal) => {
    if (literal === undefined) {
      return comment === undefined ? match : comment;
    }
    return slugArgument ? match : '"…"';
  });

// A query on one line, without comments or the values written in it
const queryLine = (query) =>
  typeof query === 'string'
    ? maskLiterals(query, ' ').replace(/\s+/g, ' ').trim()
    : '';

const queryStart = (query) => shorten(queryLine(query));

// A query's whole text as its page shows it: its lines, without the values
// written in it or the indentation they share (a template literal's)
function queryText(query) {
  if (typeof query !== 'string') {
    return '';
  }
  const lines = maskLiterals(query)
    .replace(/^(?:[^\S\n]*\n)+/, '')
    .trimEnd()
    .split('\n');
  const indents = lines
    .filter((line) => line.trim())
    .map((line) => line.match(/^\s*/)[0].length);
  const indent = Math.min(...indents);
  return Number.isFinite(indent)
    ? lines.map((line) => line.slice(indent)).join('\n')
    : '';
}

// At most QUERY_START_LENGTH characters, then …
const shorten = (text) =>
  text.length > QUERY_START_LENGTH
    ? `${text.slice(0, QUERY_START_LENGTH)}…`
    : text;

// name: where the aggregator is served (graphql, graphql/v1), for its links
// index: where our services define each query (graphql-index.json)
function createAggregator(name, index) {
  const { Aggregator } = lib.aggregator;

  const aggregator = new Aggregator();

  // One entry per query (its hash, see setGraphqlHash): an operation name can
  // be sent with different queries. Logs without a query text are grouped by
  // operation name, anonymous ones together.
  aggregator.setIdentifier(
    (log) =>
      log.getIn(['graphql', 'hash']) ||
      `operation:${log.getIn(['graphql', 'operationName']) || ''}`,
  );

  aggregator.setEnricher((entry, log) => {
    if (log.has('graphql')) {
      entry = entry.set('graphql', log.get('graphql'));
    }
    // Who sent the latest request: its identity, or its address when it has
    // none, as /identities groups them (see lastIdentity below), and its agent
    // identity is also what the identified / unidentified filter checks
    for (const field of ['identity', 'agent']) {
      entry = log.has(field)
        ? entry.set(field, log.get(field))
        : entry.delete(field);
    }
    return entry.set('lastIdentity', util.identityKey(log) || '');
  });

  // In HTML, it links to its logs, like on /identities: an address (no
  // identity) in grey
  const lastIdentity = (entry, output) => {
    const key = entry.get('lastIdentity') || '';
    if (!key || output !== 'html') {
      return key;
    }
    return util.safeHtml(
      entry.get('identity')
        ? html.logsLink('identity', key)
        : html.logsLink('identity', key, 'grey'),
    );
  };

  // The operation name, sent or read from the query. In HTML, a query our
  // code defines shows it in the color of identities, linked to its
  // definition on GitHub (all of them in the tooltip); any other query shows its start instead, in grey and on one
  // line, which says more about an unknown client than its name.
  const operation = (entry, output) => {
    const operationName = getOperationName(entry.get('graphql'));
    if (output !== 'html') {
      return operationName || '';
    }
    const definitions = index.queries[entry.getIn(['graphql', 'hash'])] || [];
    const url = definitions.length && definitionUrl(index, definitions[0]);
    const start = queryStart(entry.getIn(['graphql', 'query']));
    if (!url) {
      return start
        ? util.safeHtml(
            `<span class="grey" style="white-space: nowrap">${util.escapeHtml(start)}</span>`,
          )
        : operationName || '';
    }
    const text = operationName
      ? util.escapeHtml(operationName)
      : `<span class="grey">${util.escapeHtml(start)}</span>`;
    const title = definitions
      .map((def) => `${def.service}: ${def.file}:${def.line}`)
      .join('\n');
    return util.safeHtml(
      `<a href="${util.escapeHtml(url)}" title="${util.escapeHtml(title)}" class="${RECOGNIZED_COLOR}" style="white-space: nowrap">${text}</a>`,
    );
  };

  // The agent of the latest request, formatted as on /identities
  const { formats, colors } = lib.aggregator.defaultFormatter;
  const agentFormat = formats.find(([key]) => key === 'agent');
  const lastAgent = (entry, output) =>
    agentFormat ? agentFormat[1](entry, output) : '';

  const graphqlOperationFormatter = new lib.formatter.Formatter();

  graphqlOperationFormatter.setFormats([
    // In HTML, it links to the query's page (see registerQueryPage)
    [
      'hash',
      (entry, output) => {
        const hash = entry.getIn(['graphql', 'hash']) || '';
        return hash && output === 'html'
          ? util.safeHtml(`<a href="${name}/${hash}">${hash}</a>`)
          : hash;
      },
    ],
    ['version', (entry) => entry.getIn(['graphql', 'version']) || ''],
    ['operation', operation],
    // The latest request's variables, as the logs show them (empty without any)
    [
      'lastVariables',
      (entry, output) => {
        const shown = shownVariables(entry.get('graphql'));
        if (shown === '{}' || output !== 'html') {
          return shown === '{}' ? '' : shown;
        }
        // In HTML, in grey and on one line, cut like the start of a query
        return util.safeHtml(
          `<span class="grey" style="white-space: nowrap">${util.escapeHtml(
            shorten(shown),
          )}</span>`,
        );
      },
    ],
    ['lastAgent', lastAgent],
    ['lastIdentity', lastIdentity],
    // Named like the default sorters (count15m, execTime24h…), so the table
    // headings sort by them, as on /identities
    ['count15m', (entry) => util.aggregateCount(entry, 'per_minute')],
    ['count24h', (entry) => util.aggregateCount(entry, 'per_hour')],
    [
      'execTime15m',
      (entry) => util.formatDuration(util.aggregateSum(entry, 'per_minute')),
    ],
    [
      'execTime24h',
      (entry) => util.formatDuration(util.aggregateSum(entry, 'per_hour')),
    ],
    ['lastSeen', lib.aggregator.lastSeen],
  ]);

  graphqlOperationFormatter.colors.lastIdentity = colors.identity;
  graphqlOperationFormatter.colors.lastAgent = colors.agent;

  aggregator.setFormatter(graphqlOperationFormatter);

  return aggregator;
}

const isMutation = (log) => {
  const query = log.getIn(['graphql', 'query']) || '';
  // Skip leading whitespace and comment lines, then look for the `mutation` keyword
  return /^\s*(#[^\n]*\n\s*)*mutation\b/.test(query);
};

const hasGraphql = (log) => log.has('graphql');

// The GraphQL API a log called: v1 at /graphql/v1 (also /graphql/v1/<api
// key>), v2 at /graphql/v2 and /graphql (see the API's server/routes.ts)
const graphqlVersion = (log) =>
  /^\/graphql\/v1(?:[/?]|$)/.test(log.getIn(['request', 'url']) || '')
    ? 'v1'
    : 'v2';

// graphql.version: v1 or v2. Set before main with the hash (see
// setGraphqlHash), so every node and the logs on disk have it
function setGraphqlVersion(log) {
  return log.has('graphql')
    ? log.setIn(['graphql', 'version'], graphqlVersion(log))
    : log;
}

const isVersion = (version) => (log) =>
  log.getIn(['graphql', 'version']) === version;

// The hash of a log's GraphQL query, the first 8 characters of its MD5: the
// key of the /graphql table and of graphql-index.json. Set before main (see
// the api source in all.js), so every node and the logs on disk have it
function setGraphqlHash(log) {
  return log.hasIn(['graphql', 'query'])
    ? log.setIn(
        ['graphql', 'hash'],
        util.md5(log.getIn(['graphql', 'query'])).slice(0, 8),
      )
    : log;
}

// Query texts indexed at most: past this number (a client sending unique
// queries), new queries stay in their logs
const MAX_KNOWN_QUERIES = 10000;

/**
 * What Watch writes of GraphQL logs to disk, and reads back (Hyperwatch's
 * modules.history.disk transform and restore). Query texts are most of a
 * GraphQL log, and the same ones keep coming: each one is written once to
 * <dir>/graphql-queries.ndjson ({ hash, query } per line), and logs keep
 * graphql.hash only. restore() puts the text back.
 */
function createDiskCompactor(dir) {
  const file = path.join(dir, 'graphql-queries.ndjson');
  // hash → [offset, length, full MD5 of the text] of its line in the file.
  // The hash is 8 characters: two texts may share one, the full MD5 tells
  const index = new Map();
  let size = 0;
  // Whether the file ends with a newline (or is empty)
  let endsWithNewline = true;

  // Texts written before a restart: logs written then refer to them
  try {
    const content = fs.readFileSync(file);
    let offset = 0;
    while (offset < content.length && index.size < MAX_KNOWN_QUERIES) {
      const end = content.indexOf(0x0a, offset);
      if (end === -1) {
        break;
      }
      try {
        const { hash, query } = JSON.parse(content.subarray(offset, end));
        if (
          typeof hash === 'string' &&
          typeof query === 'string' &&
          !index.has(hash)
        ) {
          index.set(hash, [offset, end - offset, util.md5(query)]);
        }
      } catch (err) {
        // A line cut by a crash
      }
      offset = end + 1;
    }
    size = content.length;
    endsWithNewline = !size || content[size - 1] === 0x0a;
  } catch (err) {
    // No file yet
  }
  let dirReady = false;
  // The file couldn't be checked after a failed write: texts stay in logs
  let broken = false;

  // After a failed write (e.g. disk full), part of the line may be in the
  // file: read where it really ends
  function resync() {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        size = fs.fstatSync(fd).size;
        const byte = Buffer.alloc(1);
        if (size) {
          fs.readSync(fd, byte, 0, 1, size - 1);
        }
        endsWithNewline = !size || byte[0] === 0x0a;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      broken = err.code !== 'ENOENT';
      if (!broken) {
        size = 0;
        endsWithNewline = true;
      }
    }
  }

  // Whether the text of `hash` is in the file. Synchronous, so a text is
  // never left behind a log that refers to it; only new queries are written
  // (one append each), and a text whose hash is taken by another stays in
  // its log
  function record(hash, query) {
    const md5 = util.md5(query);
    if (index.has(hash)) {
      return index.get(hash)[2] === md5;
    }
    if (broken || index.size >= MAX_KNOWN_QUERIES) {
      return false;
    }
    const line = Buffer.from(`${JSON.stringify({ hash, query })}\n`);
    // A line cut by a crash: start a line of our own
    const prefix = endsWithNewline ? '' : '\n';
    try {
      if (!dirReady) {
        fs.mkdirSync(dir, { recursive: true });
        dirReady = true;
      }
      fs.appendFileSync(file, Buffer.concat([Buffer.from(prefix), line]));
    } catch (err) {
      resync();
      return false;
    }
    size += prefix.length;
    endsWithNewline = true;
    index.set(hash, [size, line.length - 1, md5]);
    size += line.length;
    return true;
  }

  function transform(log) {
    const query = log.getIn(['graphql', 'query']);
    if (typeof query !== 'string') {
      return log;
    }
    const withHash = log.hasIn(['graphql', 'hash']) ? log : setGraphqlHash(log);
    if (!record(withHash.getIn(['graphql', 'hash']), query)) {
      return log;
    }
    return withHash.deleteIn(['graphql', 'query']);
  }

  async function restore(log) {
    const hash = log.getIn(['graphql', 'hash']);
    if (!hash || log.hasIn(['graphql', 'query']) || !index.has(hash)) {
      return log;
    }
    const [offset, length, md5] = index.get(hash);
    const handle = await fs.promises.open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, offset);
      const { query } = JSON.parse(buffer);
      return typeof query === 'string' && util.md5(query) === md5
        ? log.setIn(['graphql', 'query'], query)
        : log;
    } finally {
      await handle.close();
    }
  }

  return { transform, restore };
}

const AGGREGATOR_COLUMNS = [
  'hash',
  'version',
  'operation',
  'lastVariables',
  'lastAgent',
  'lastIdentity',
  'count',
  'execTime',
  'lastSeen',
];

// ?q= on an aggregator's page, JSON and CSV: only the queries with this text
// in their operation name, hash or query (as queryLine() has it: a value
// written in a query isn't searched), ignoring case. Hyperwatch's route reads
// the entries with getData(), which doesn't know the request: the search
// follows it in an AsyncLocalStorage. Before registerAggregator().
function registerSearch(name, aggregator) {
  const searches = new AsyncLocalStorage();

  const getData = aggregator.getData.bind(aggregator);
  aggregator.getData = (options) => {
    const matches = searches.getStore();
    if (!matches) {
      return getData(options);
    }
    const { filter } = options;
    return getData({
      ...options,
      filter: (entry) => (!filter || filter(entry)) && matches(entry),
    });
  };

  app.api.get(`/${name}{.:format}`, (req, res, next) => {
    const text =
      typeof req.query.q === 'string'
        ? req.query.q.replace(/\s+/g, ' ').trim().toLowerCase()
        : '';
    if (!text) {
      return next();
    }
    const matches = (entry) =>
      [
        getOperationName(entry.get('graphql')),
        entry.getIn(['graphql', 'hash']),
        queryLine(entry.getIn(['graphql', 'query'])),
      ].some((value) => value && value.toLowerCase().includes(text));
    // Hyperwatch's empty page says that no logs came in
    if (
      !req.params.format &&
      !req.query.raw &&
      !aggregator.entries.some(matches)
    ) {
      return res.send(
        html.page(
          req,
          { title: name },
          `<p class="grey">No query matches “${util.escapeHtml(req.query.q)}”. <a href="${name}">All queries</a></p>`,
        ),
      );
    }
    searches.run(matches, next);
  });
}

// One query of an aggregator, by the hash its table shows: /graphql/<hash>
// and /graphql/<hash>.json, its row, its whole text (queryText()) and where
// our services define it
function registerQueryPage(name, aggregator, index) {
  app.api.get(`/${name}/:hash{.:format}`, (req, res, next) => {
    const { hash, format } = req.params;
    // Entries are kept by the MD5 of their identifier
    const entry =
      /^[0-9a-f]{8}$/.test(hash) &&
      (!format || format === 'json') &&
      aggregator.get(util.md5(hash));
    if (!entry) {
      return next();
    }
    const query = queryText(entry.getIn(['graphql', 'query']));
    const definitions = (index.queries[hash] || []).map((def) => ({
      service: def.service,
      file: def.file,
      line: def.line,
      url: definitionUrl(index, def),
    }));
    if (format === 'json') {
      return res.send({
        ...aggregator.formatter.formatObject(entry, 'text'),
        query,
        definitions,
      });
    }
    const row = {
      ...aggregator.formatter.formatObject(entry, 'html'),
      // The text below has it all
      operation: util.escapeHtml(
        getOperationName(entry.get('graphql')) || '(anonymous)',
      ),
    };
    const links = definitions.map(({ service, file, line, url }) => {
      const text = util.escapeHtml(`${service}: ${file}:${line}`);
      return url
        ? `<a href="${util.escapeHtml(url)}" class="${RECOGNIZED_COLOR}">${text}</a>`
        : text;
    });
    res.send(
      html.page(
        req,
        { title: `${name}/${hash}` },
        [
          util.formatTable([row]),
          `<pre>${util.escapeHtml(query)}</pre>`,
          ...(links.length ? [`<p>${links.join('<br>')}</p>`] : []),
        ].join(''),
      ),
    );
  });
}

// Registers `graphql`, a branch of GraphQL logs (they need their graphql hash
// and version first, see setGraphqlHash and setGraphqlVersion), as the
// graphql node with its v1, v2, mutation and slow nodes, the /graphql,
// /graphql/v1, /graphql/v2 and /graphql/fields aggregators and the GraphQL
// request format
function registerGraphqlNodes(graphql) {
  lib.logger.defaultFormatter.replaceFormat('request', formatRequest);

  graphql.registerNode('graphql');

  const index = loadIndex();

  const aggregator = createAggregator('graphql', index);
  registerSearch('graphql', aggregator);
  graphql.map((log) => aggregator.processLog(log), 'graphql aggregator');
  app.api.registerAggregator('graphql', aggregator, {
    nav: { group: 'graphql', label: 'all' },
    identityFilter: true,
    columns: AGGREGATOR_COLUMNS,
  });
  registerQueryPage('graphql', aggregator, index);

  // One node (graphql-v1) and one aggregator (/graphql/v1) per API version,
  // in the graphql navigation group after "all"
  for (const version of ['v1', 'v2']) {
    const node = graphql.filter(isVersion(version), `graphql ${version}`);
    node.registerNode(`graphql-${version}`);

    const name = `graphql/${version}`;
    const versionAggregator = createAggregator(name, index);
    registerSearch(name, versionAggregator);
    node.map((log) => versionAggregator.processLog(log), `${name} aggregator`);
    app.api.registerAggregator(name, versionAggregator, {
      nav: { group: 'graphql', label: version },
      identityFilter: true,
      columns: AGGREGATOR_COLUMNS.filter((column) => column !== 'version'),
    });
    registerQueryPage(name, versionAggregator, index);

    if (version === 'v2') {
      registerFields(node);
    }
  }

  graphql.filter(isMutation, 'is mutation').registerNode('graphql-mutation');

  registerSlowNodes(graphql, { prefix: 'graphql-' });
}

module.exports = {
  createDiskCompactor,
  hasGraphql,
  registerApplicationNodes,
  registerGraphqlNodes,
  setGraphqlHash,
  setGraphqlVersion,
};
