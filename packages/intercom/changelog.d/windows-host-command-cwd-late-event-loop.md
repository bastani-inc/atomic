### Fixed

- On Windows, the broker's machine-identity commands still start in a local folder such as `C:\Windows` when the broker runs in a network share folder that stops answering and the broker itself was busy while it checked folders. Before, such a command could start in the share's folder.
