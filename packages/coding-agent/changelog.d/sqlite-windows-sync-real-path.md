### Fixed

- On Windows, the session store's synchronous open resolves its database file with the system's own call, as its asynchronous open already did. It no longer needs the "Read attributes" permission on the folders above the file, and both opens name the file, and so its open lock, alike.
