// Writes frontend-routes.json: the frontend's routes in the order its server
// matches them, for /routes/frontend (routes.js). The frontend routes most
// requests through Next.js rewrites (rewrites.ts) and pages, which give the
// logs no route, and there are too many to copy by hand like the other
// services' tables.
//
//   node scripts/frontend-routes.js [--commit <sha>] [--dir ~/Dev/opencollective]
//
// It checks the commit (by default the latest deploy of oc-prod-frontend, from
// `heroku releases`) out in a temporary git worktree of the local clone
// (<dir>/frontend, fetched first), loads its next.config.js and pages, and
// compiles each route with Next.js's own path-to-regexp, from the clone's
// node_modules (they should be installed). Order, as in Next.js's router:
//
// 1. the routes of the Express server (server/routes.ts), before Next.js
// 2. the trailing slash redirect, then the redirects of next.config.js
// 3. the rewrites' beforeFiles, if any
// 4. the files in public/ (public/static excepted: Watch leaves /static out)
//    and the pages without a parameter, case-sensitive
// 5. the rewrites (afterFiles)
// 6. the pages with a parameter (pages/api/id/[id]), then the fallback rewrites
//
// Run it after a frontend deploy that changes its routes, and commit the file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OUTPUT = path.join(__dirname, '..', 'frontend-routes.json');
const REPO = 'opencollective/opencollective-frontend';
const APP = 'oc-prod-frontend';

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const log = (message) => process.stderr.write(`${message}\n`);
const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', ...options });

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// server/routes.ts, the Express routes that answer before Next.js (its
// /static/*path is left out, as Watch leaves /static out)
const EXPRESS = [
  { route: '/public/images', regexp: '^\\/public\\/images(?:\\/.*)?$' },
  {
    route: '/favicon.:ext',
    regexp: '^\\/favicon\\.([^/]+?)\\/?$',
    groups: ['ext'],
  },
  { route: '/api/download-file', regexp: '^\\/api\\/download-file\\/?$' },
];

// Next.js redirects /path/ to /path (308) before its other routes
const TRAILING_SLASH = { route: '/:path*/', regexp: '^\\/.+\\/$' };

// In the worktree: the routes, in order, as { type, route, regexp, flags, groups }
async function extract(dir) {
  const resolve = (name) => require.resolve(name, { paths: [dir] });
  const { pathToRegexp } = require(
    resolve('next/dist/compiled/path-to-regexp'),
  );
  const { buildCustomRoute } = require(
    resolve('next/dist/lib/build-custom-route'),
  );

  const loaded = require(path.join(dir, 'next.config.js'));
  const config = await (typeof loaded === 'function'
    ? loaded('phase-production-server', { defaultConfig: {} })
    : loaded);
  const redirects = config.redirects ? await config.redirects() : [];
  const rewrites = config.rewrites ? await config.rewrites() : [];
  const {
    beforeFiles = [],
    afterFiles = [],
    fallback = [],
  } = Array.isArray(rewrites) ? { afterFiles: rewrites } : rewrites;

  // A redirect or rewrite: Next.js's regular expression (case-insensitive),
  // with the name of each parameter, a capturing group each
  const custom = (type) => (route) => {
    const keys = [];
    pathToRegexp(route.source, keys, {
      strict: true,
      sensitive: false,
      delimiter: '/',
    });
    const { regex } = buildCustomRoute(type, route, ['/_next']);
    return {
      type,
      route: route.source,
      regexp: regex,
      flags: 'i',
      groups: keys.map((key) => String(key.name)),
    };
  };

  const files = [];
  (function walk(folder, prefix) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const route = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (route !== '/static') {
          walk(path.join(folder, entry.name), route);
        }
      } else {
        files.push(route);
      }
    }
  })(path.join(dir, 'public'), '');

  const pages = [];
  (function walk(folder, prefix) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') {
          walk(path.join(folder, entry.name), `${prefix}/${entry.name}`);
        }
        continue;
      }
      if (
        !/\.[jt]sx?$/.test(entry.name) ||
        /\.test\.[jt]sx?$/.test(entry.name)
      ) {
        continue;
      }
      const route =
        `${prefix}/${entry.name.replace(/\.[jt]sx?$/, '')}`.replace(
          /\/index$/,
          '',
        ) || '/';
      if (!/^\/(_app|_document|_error|404|500)$/.test(route)) {
        pages.push(route);
      }
    }
  })(path.join(dir, 'pages'), '');
  pages.sort();

  const literal = (type) => (route) => ({
    type,
    route,
    regexp: `^${escapeRegExp(route)}${route === '/' ? '' : '\\/?'}$`,
  });

  // pages/api/id/[id].ts → ^/api/id/([^/]+?)/?$, catch-alls as Next.js reads them
  const dynamicPage = (route) => {
    const groups = [];
    const regexp = route
      .split('/')
      .slice(1)
      .map((segment) => {
        const match = /^\[(\[)?(\.\.\.)?([^\]]+)\]\]?$/.exec(segment);
        if (!match) {
          return `\\/${escapeRegExp(segment)}`;
        }
        groups.push(match[3]);
        if (match[1]) {
          return '(?:\\/(.+?))?';
        }
        return match[2] ? '\\/(.+?)' : '\\/([^/]+?)';
      })
      .join('');
    return { type: 'page', route, regexp: `^${regexp}\\/?$`, groups };
  };
  const isDynamic = (route) => /\[[^/]+\]/.test(route);

  return [
    ...EXPRESS.map((route) => ({ type: 'express', ...route })),
    { type: 'redirect', ...TRAILING_SLASH },
    ...redirects.map(custom('redirect')),
    ...beforeFiles.map(custom('rewrite')),
    ...files.map(literal('file')),
    ...pages.filter((route) => !isDynamic(route)).map(literal('page')),
    ...afterFiles.map(custom('rewrite')),
    ...pages.filter(isDynamic).map(dynamicPage),
    ...fallback.map(custom('rewrite')),
  ];
}

function latestDeploy() {
  const releases = JSON.parse(
    run('heroku', ['releases', '-a', APP, '-n', '20', '--json']),
  );
  for (const release of releases) {
    const match = /^Deploy ([0-9a-f]{7,40})\b/.exec(release.description || '');
    if (match && release.status === 'succeeded') {
      return match[1];
    }
  }
  throw new Error(`No deploy found in the releases of ${APP}`);
}

async function main() {
  if (process.argv[2] === '--extract') {
    const routes = await extract(path.resolve(process.argv[3]));
    process.stdout.write(JSON.stringify(routes));
    return;
  }

  const dir = option('dir', path.join(os.homedir(), 'Dev', 'opencollective'));
  const clone = path.join(dir, 'frontend');
  run('git', ['fetch', '--quiet', 'origin'], { cwd: clone });
  const commit = run(
    'git',
    ['rev-parse', `${option('commit') || latestDeploy()}^{commit}`],
    {
      cwd: clone,
    },
  ).trim();

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-routes-'));
  run('git', ['worktree', 'add', '--quiet', '--detach', worktree, commit], {
    cwd: clone,
  });
  let routes;
  try {
    fs.symlinkSync(
      path.join(clone, 'node_modules'),
      path.join(worktree, 'node_modules'),
    );
    // Its own process: next.config.js reads the environment (NEW_PRICING
    // changes a rewrite's destination, never its source)
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    routes = JSON.parse(
      run(process.execPath, [__filename, '--extract', worktree], {
        cwd: worktree,
        env,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } finally {
    run('git', ['worktree', 'remove', '--force', worktree], { cwd: clone });
  }

  // A route without a parameter has no groups
  routes = routes.map(({ groups, ...route }) =>
    groups?.length ? { ...route, groups } : route,
  );
  // As prettier writes it (short groups on one line), so CI's check passes
  const prettier = require('prettier');
  const json = await prettier.format(
    JSON.stringify({ repo: REPO, commit, routes }),
    { ...(await prettier.resolveConfig(OUTPUT)), filepath: OUTPUT },
  );
  fs.writeFileSync(OUTPUT, json);
  const types = {};
  for (const { type } of routes) {
    types[type] = (types[type] || 0) + 1;
  }
  log(
    `frontend ${commit.slice(0, 8)}: ${routes.length} routes (${Object.entries(
      types,
    )
      .map(([type, count]) => `${count} ${type}`)
      .join(', ')}) written to ${path.relative(process.cwd(), OUTPUT)}`,
  );
}

main().catch((error) => {
  log(error.stack);
  process.exitCode = 1;
});
