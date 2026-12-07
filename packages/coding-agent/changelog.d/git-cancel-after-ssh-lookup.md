### Fixed

- A blueprint action's `git fetch` that is cancelled while Atomic reads your ssh settings is no longer started anyway. Before, a cancel that came between that read and the fetch was missed, and the fetch ran until it finished or timed out.
