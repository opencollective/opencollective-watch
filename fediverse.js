// Link previews from Fediverse servers (Mastodon, Misskey, Pleroma…) name
// their server in the user agent, e.g.
//   Mastodon/5.0.0 (http.rb/5.3.1; +https://wireless-iot.social/)
//   Misskey/2025.4.8 (https://terberlo.dog/)
//   Akkoma 3.19.0; https://florp.social
//   http.rb/5.1.1 (Mastodon/4.1.25; +https://know.me.uk/) Bot
// No ranges are published, so the server is trusted only when its domain
// resolves to the request's address, or the address's forward-confirmed
// reverse DNS name is under that domain. About half of the servers pass:
// many fetch from another machine or put their domain behind a CDN, and
// stay without an identity.

const dns = require('dns');
const net = require('net');

const SOFTWARE =
  'Mastodon|Misskey|Pleroma|Akkoma|Iceshrimp|Sharkey|GoToSocial|Firefish|Friendica|Hubzilla|Pixelfed|PeerTube|Lemmy|Mbin';
const FEDIVERSE_SERVER = new RegExp(
  `\\b(?:${SOFTWARE})\\b.*?\\bhttps?://([a-z0-9-]+(?:\\.[a-z0-9-]+)+)`,
  'i',
);

const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 2 });

// Addresses of each domain, kept an hour (5 minutes when there are none:
// the lookup may have timed out), at most MAX_DOMAINS domains
const TTL = 60 * 60 * 1000;
const EMPTY_TTL = 5 * 60 * 1000;
const MAX_DOMAINS = 10000;
const cache = new Map();

async function resolveAll(domain) {
  const results = await Promise.allSettled([
    resolver.resolve4(domain),
    resolver.resolve6(domain),
  ]);
  return results
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => result.value);
}

function addressesOf(domain) {
  const cached = cache.get(domain);
  if (cached && cached.expires > Date.now()) {
    return cached.addresses;
  }
  if (cache.size >= MAX_DOMAINS) {
    // The oldest entry first: a Map keeps insertion order
    cache.delete(cache.keys().next().value);
  }
  // The promise is cached, so concurrent requests share one lookup
  const entry = { expires: Date.now() + TTL };
  entry.addresses = resolveAll(domain)
    .catch(() => [])
    .then((addresses) => {
      if (addresses.length === 0) {
        entry.expires = Date.now() + EMPTY_TTL;
      }
      return addresses;
    });
  cache.delete(domain);
  cache.set(domain, entry);
  return entry.addresses;
}

// IPv6 written differently (2001:db8::1, 2001:0db8:0:0::1) compare equal
function sameAddress(a, b) {
  const blockList = new net.BlockList();
  try {
    blockList.addAddress(a, a.includes(':') ? 'ipv6' : 'ipv4');
    return blockList.check(b, b.includes(':') ? 'ipv6' : 'ipv4');
  } catch {
    return false;
  }
}

function underDomain(hostname, domain) {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return name === domain || name.endsWith(`.${domain}`);
}

async function setFediverseIdentity(log) {
  if (log.has('identity')) {
    return log;
  }
  const userAgent = log.getIn(['request', 'headers', 'user-agent']) || '';
  const match = userAgent.match(FEDIVERSE_SERVER);
  const address = log.getIn(['address', 'value']);
  if (!match || !address) {
    return log;
  }
  const domain = match[1].toLowerCase();

  const hostname = log.getIn(['hostname', 'value']);
  const verified = log.getIn(['hostname', 'verified']) === true;
  if (verified && hostname && underDomain(hostname, domain)) {
    return log.set('identity', `fediverse:${domain}`);
  }

  const addresses = await addressesOf(domain);
  return addresses.some((candidate) => sameAddress(candidate, address))
    ? log.set('identity', `fediverse:${domain}`)
    : log;
}

module.exports = { setFediverseIdentity, FEDIVERSE_SERVER };
