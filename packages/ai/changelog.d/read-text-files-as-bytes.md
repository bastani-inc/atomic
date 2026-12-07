### Fixed

- The `atomic-ai` command no longer crashes on Node 24.21 to 24.23 when it reads its credentials file while another program rewrites it: it reads the file as bytes and decodes it.
