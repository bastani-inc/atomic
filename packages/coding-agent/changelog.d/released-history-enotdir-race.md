### Fixed

- A store that makes its directory for released sessions' history while another store of the same thread closes and removes the process directory now makes both again when Node reports that removal as `ENOTDIR`, as it already did for `ENOENT`. Before, the store reported `spill-dir-refused` and kept every released session's history in memory.
