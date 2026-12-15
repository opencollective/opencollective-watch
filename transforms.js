const { util } = require('@hyperwatch/hyperwatch');

// Per-service log transforms, shared by the service configs (api.js,
// frontend.js, images.js…) and the merged one (all.js)

// Identities of our own servers, whichever service logs their requests
const SERVICE_IDENTITIES = {
  frontend: 'Open Collective Frontend',
  images: 'Open Collective Images',
  rest: 'Open Collective REST',
  pdf: 'Open Collective PDF',
  'contributors-svg': 'Contributors SVG',
};

// The service names the API gives to our servers (identifyService), as the
// application each one sends in oc-application. The frontend also runs on
// Vercel, with its own secret and its own identity. Not here: the API's
// "workers" are our Cloudflare Workers, which forward the requests of any
// visitor: those keep the visitor's identity.
const API_SERVICES = {
  frontend: 'frontend',
  'frontend-vercel': 'frontend',
  images: 'images',
  rest: 'rest',
  pdf: 'pdf',
  'contributors-svg': 'contributors-svg',
};

const VERCEL_FRONTEND_IDENTITY = 'Vercel Frontend';

// api: the API checks the oc-secret of a call and logs which of our servers it
// recognized as opencollective.service (name, verified). Watch uses that
// decision, and replaces the header with [verified] or [unverified]: logs are
// kept in history and shown, the secret must not be. Runs as logs arrive,
// before any node keeps them.
function setVerifiedService(log) {
  const secret = log.getIn(['request', 'headers', 'oc-secret']);
  if (secret === undefined) {
    return log;
  }
  const service = log.getIn(['opencollective', 'service', 'name']);
  const verified =
    log.getIn(['opencollective', 'service', 'verified']) === true;
  log = log.setIn(
    ['request', 'headers', 'oc-secret'],
    verified ? '[verified]' : '[unverified]',
  );
  if (!verified || !API_SERVICES[service]) {
    return log;
  }
  if (service === 'frontend-vercel') {
    log = log.set('verifiedDeployment', 'vercel');
  }
  return log.set('verifiedApplication', API_SERVICES[service]);
}

// api: identify collectives (signed-in users…), and tag calls from our own
// services
function setApplicationAndIdentity(log) {
  if (log.hasIn(['opencollective', 'collective', 'slug'])) {
    log = log.set(
      'identity',
      `@${log.getIn(['opencollective', 'collective', 'slug'])}`,
    );
  }
  const application = log.getIn(['request', 'headers', 'oc-application']);
  if (SERVICE_IDENTITIES[application]) {
    log = log.set('application', application);
    // Browsers also send oc-application (client-side GraphQL calls): only
    // calls with a verified oc-secret (setVerifiedService, from the API) are our servers.
    // Our server prevails over the user it calls on behalf of.
    if (log.get('verifiedApplication') === application) {
      log = log.set(
        'identity',
        log.get('verifiedDeployment') === 'vercel'
          ? VERCEL_FRONTEND_IDENTITY
          : SERVICE_IDENTITIES[application],
      );
    }
  }
  return log;
}

// frontend: Next.js internals (/_next, …) and static files
function isAsset(log) {
  return /^\/(_|static)/.test(log.getIn(['request', 'url']));
}

// frontend: /signin/<token> → /signin/_authentication_token_, the query
// dropped. /signin/sent (a page of its own) and a trailing slash (redirected)
// are kept, so /routes/frontend still tells these requests apart
const SIGNIN = /^\/signin\/([^/?]*)(\/?)/;

function redactSigninToken(log) {
  return log.updateIn(['request', 'url'], (url) => {
    const match = SIGNIN.exec(url);
    if (!match) {
      return url;
    }
    const [, segment, slash] = match;
    const kept =
      segment === '' || segment.toLowerCase() === 'sent'
        ? segment
        : '_authentication_token_';
    return `/signin/${kept}${slash}`;
  });
}

// images: the images server fetching its own images, e.g. avatars for
// banners. Identified by user agent only: these fetches never send oc-secret,
// as their URLs are user-controlled.
function setImagesIdentity(log) {
  return log.getIn(['agent', 'family']) === 'opencollective-images'
    ? log.set('identity', SERVICE_IDENTITIES.images)
    : log;
}

// An input whose logs go through `transform` as they're received, before
// the pipeline and its nodes (raw, input-N), which keep them in their history
function transformInput(websocketInput, transform) {
  return {
    ...websocketInput,
    start: (handlers) =>
      websocketInput.start({
        ...handlers,
        success: (log) => handlers.success(transform(log)),
      }),
  };
}

module.exports = {
  isAsset,
  redactSigninToken,
  setApplicationAndIdentity,
  setImagesIdentity,
  transformInput,
  setVerifiedService,
};
