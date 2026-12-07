### Fixed

- Atomic no longer crashes on Node 24.21 to 24.23 when it reads a file that another program is rewriting at that moment, such as settings, the trust store, or session, lock and state files. Those Node versions abort the whole process when `readFileSync(path, "utf8")` reads a file another process is cutting and writing again in place; Atomic now reads every such file as bytes and decodes them itself.
