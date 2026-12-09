### Fixed

- Package split builds now write identical output on repeated runs. Virtual entry facades and cached compiled modules now pass the package's `package.json` path during resolution, so CommonJS dependencies always use ESM interoperability mode ([#8110](https://github.com/bastani-inc/atomic/pull/8110)).
