validator.js 13.15.35 (MIT, see LICENSE): `isEmail` and the files it imports,
copied from the npm package's `es/lib` folder with the relative layout kept.

The only change: `.js` added to the relative import paths, so browsers can load
the files as ES modules. Imported by `assets/js/register-logic.js`.

To upgrade, copy into a new `validator-<version>/` folder and point the import
at it: `/assets/` is served as immutable, so the folder name is the cache-busting.
