### Fixed

- On Linux, a release save (the one that ends a session) refuses with `busy`, changing nothing, while another mount namespace still holds the worktree's file system, and names the programs there, such as a container or sandbox started while the worktree was mounted. After its unmount it saves only once the worktree's loop device lets go of the image; otherwise it refuses and mounts the worktree again. Before, such a save read an image that those programs could still change.
