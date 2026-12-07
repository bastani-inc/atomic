### Fixed

- On Windows, when Atomic runs in a folder on a network share that stops answering, the programs it starts (git, MCP servers, shell helpers) still start in a local folder such as `C:\Windows` if Atomic itself was busy while it checked folders. Before, a busy moment could use up the whole check, and the program started in the share's folder, where it could hang.
