### Fixed

- Publishing a prepared base refuses an image that grew past 1 TiB after it was hashed, before packing reads it, with `image-too-large`. Packing used to read such an image to its end before the check after packing refused it.
