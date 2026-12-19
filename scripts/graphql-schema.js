// Writes graphql-schema-v2.graphql: the API's GraphQL v2 schema, without its
// descriptions, for /graphql/fields (graphql-fields.js).
//
//   node scripts/graphql-schema.js [--commit <sha>] [--dir ~/Dev/opencollective]
//
// It reads server/graphql/schemaV2.graphql at the commit (by default the
// latest deploy of opencollective-prod-api, from `heroku releases`) in the
// local clone (<dir>/api, fetched first).
//
// Run it after an API deploy that changes the schema, and commit the file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { parse, print, visit } = require('graphql');

const OUTPUT = path.join(__dirname, '..', 'graphql-schema-v2.graphql');
const APP = 'opencollective-prod-api';

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function deployedCommit() {
  const releases = JSON.parse(
    run('heroku', ['releases', '-a', APP, '-n', '50', '--json']),
  );
  for (const { description } of releases) {
    const match = /^Deploy ([0-9a-f]{7,40})\b/.exec(description || '');
    if (match) {
      return match[1];
    }
  }
  throw new Error(`No deploy in the latest releases of ${APP}`);
}

const dir = path.join(
  option('dir', path.join(os.homedir(), 'Dev/opencollective')),
  'api',
);
run('git', ['-C', dir, 'fetch', '--quiet', 'origin']);
const commit = run('git', [
  '-C',
  dir,
  'rev-parse',
  option('commit') || deployedCommit(),
]).trim();
const schema = parse(
  run('git', ['-C', dir, 'show', `${commit}:server/graphql/schemaV2.graphql`]),
);
const withoutDescriptions = visit(schema, {
  enter: (node) =>
    node.description ? { ...node, description: undefined } : undefined,
});
fs.writeFileSync(
  OUTPUT,
  `# opencollective-api ${commit}, written by scripts/graphql-schema.js\n\n${print(withoutDescriptions)}\n`,
);
process.stderr.write(`${path.basename(OUTPUT)}: ${commit}\n`);
