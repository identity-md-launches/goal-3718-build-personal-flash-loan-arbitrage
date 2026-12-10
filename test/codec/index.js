// Entry point that makes `node --test test/codec` work.
//
// Node 22+ treats a positional argument of `node --test` as a file or glob, not as a directory
// to search, so the directory form ends up executing `node test/codec`, which resolves to this
// file. When, and only when, it was started that way, it loads every *.test.mjs beside it.
// Started any other way (for example by `node --test` discovering it as a file under test/)
// it does nothing, so no test runs twice. Equivalent: node --test "test/codec/*.test.mjs".
//
// Written with dynamic import() only, so it is valid whether Node reads .js as CommonJS or ESM.
const entry = process.argv[1];
if (entry) {
  Promise.all([import('node:fs'), import('node:path'), import('node:url')])
    .then(async ([fs, path, url]) => {
      const dir = path.resolve(entry);
      const stat = fs.statSync(dir, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory()) return;
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.endsWith('.test.mjs')) await import(url.pathToFileURL(path.join(dir, name)).href);
      }
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
