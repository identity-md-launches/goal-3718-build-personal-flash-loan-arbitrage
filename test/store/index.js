// Lets `node --test test/store` work: since Node 21 a directory argument is loaded as a module, not
// searched for test files. Dynamic import, so it loads the same with or without "type": "module".
import('./csv.test.mjs');
import('./store.test.mjs');
