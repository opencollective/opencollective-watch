// User agents aggregator (/useragents): one entry per User-Agent header, as
// sent, across all services, to survey the most common ones by hits or by
// distinct addresses. A signature (/signatures) is the user agent with
// Accept, Accept-Language and DNT, so one user agent spreads over many
// signatures; here they count together.
//
// Like every aggregator, it keeps about the top 1,000 entries for each
// sorter (count, addressCount…), not every user agent seen: for the complete
// list of a day, read the disk logs (.hyperwatch-data/logs/all/node-main).

const { app, lib, util } = require('@hyperwatch/hyperwatch');
const {
  touch,
  prune,
  countRecent,
} = require('@hyperwatch/hyperwatch/src/lib/recent-map');
const { agentFormat } = require('@hyperwatch/hyperwatch/src/modules/agent');

// Requests without a User-Agent header
const NO_USER_AGENT = '(none)';

// Longer user agents are cut, to bound the memory of junk headers
const MAX_LENGTH = 512;

// In HTML, user agents are cut at this many characters (whole in the tooltip)
const SHOWN_LENGTH = 120;

const addressCount15m = (entry) => countRecent(entry.get('addresses'), 15 * 60);
const addressCount24h = (entry) => countRecent(entry.get('addresses'));

function createAggregator() {
  const { Aggregator } = lib.aggregator;
  const aggregator = new Aggregator();

  aggregator.setIdentifier((log) => {
    const ua = log.getIn(['request', 'headers', 'user-agent']);
    return ua ? String(ua).slice(0, MAX_LENGTH) : NO_USER_AGENT;
  });

  // The parsed agent, the latest identity and address, and the distinct
  // addresses with when they were last seen (pruned to 24h), as on
  // /signatures
  aggregator.setEnricher((entry, log) => {
    for (const field of ['identity', 'agent']) {
      entry = log.has(field)
        ? entry.set(field, log.get(field))
        : entry.delete(field);
    }
    entry = entry.set('lastIdentity', util.identityKey(log) || '');
    const address = log.getIn(['address', 'value']);
    if (address) {
      entry = entry
        .set('lastAddress', address)
        .update('addresses', (map) => touch(map, address));
    }
    return entry;
  });

  aggregator.setEntryGc((entry) =>
    entry.has('addresses') ? entry.update('addresses', prune) : entry,
  );

  aggregator.sorters.addressCount15m = addressCount15m;
  aggregator.sorters.addressCount24h = addressCount24h;

  const { colors } = lib.aggregator.defaultFormatter;

  // Comes from requests: escaped in HTML, on one line, cut at SHOWN_LENGTH
  const userAgent = (entry, output) => {
    const value = entry.get('identifier') || '';
    if (output !== 'html') {
      return value;
    }
    const shown =
      value.length > SHOWN_LENGTH ? `${value.slice(0, SHOWN_LENGTH)}…` : value;
    const title = shown === value ? '' : ` title="${util.escapeHtml(value)}"`;
    return util.safeHtml(
      `<span style="white-space: nowrap"${title}>${util.escapeHtml(shown)}</span>`,
    );
  };

  const lastIdentity = (entry, output) => {
    const key = entry.get('lastIdentity') || '';
    return output === 'html' ? util.escapeHtml(key) : key;
  };

  const statusCount = (key) => (entry) =>
    entry.getIn(['speed', key]) ? util.aggregateCount(entry, key) : 0;

  const formatter = new lib.formatter.Formatter();
  formatter.setFormats([
    ['userAgent', userAgent],
    ['agent', agentFormat],
    ['lastIdentity', lastIdentity],
    // Named like the sorters, so the table headings sort by them
    ['addressCount15m', addressCount15m],
    ['addressCount24h', addressCount24h],
    ['lastAddress', (entry) => entry.get('lastAddress') || ''],
    ['count15m', (entry) => util.aggregateCount(entry, 'per_minute')],
    ['count24h', (entry) => util.aggregateCount(entry, 'per_hour')],
    ['2xx15m', statusCount('2xx_per_minute')],
    ['2xx24h', statusCount('2xx_per_hour')],
    ['4xx15m', statusCount('4xx_per_minute')],
    ['4xx24h', statusCount('4xx_per_hour')],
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
  formatter.colors.agent = colors.agent;
  formatter.colors.lastIdentity = colors.identity;
  aggregator.setFormatter(formatter);

  return aggregator;
}

// Registers /useragents on the main node
function registerUserAgentsAggregator(pipeline) {
  const aggregator = createAggregator();
  pipeline
    .getNode('main')
    .map((log) => aggregator.processLog(log), 'useragents aggregator');
  app.api.registerAggregator('useragents', aggregator, {
    identityFilter: true,
    columns: [
      'userAgent',
      'agent',
      'lastIdentity',
      'addressCount',
      'lastAddress',
      'count',
      'execTime',
      'lastSeen',
    ],
  });
}

module.exports = { registerUserAgentsAggregator };
