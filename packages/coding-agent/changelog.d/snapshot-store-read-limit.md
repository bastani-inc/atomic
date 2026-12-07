### Fixed

- A wake, restore or fork refuses a stored chunk or base whose size isn't the one its manifest records as soon as the snapshot storage reports or sends another size: by the object's stored size, the download's `Content-Length`, or a download that runs on past that size. It used to read the whole object first, holding it in memory on client-side encrypted storage, and refuse it only afterwards. The refusal names the object, the size its manifest records and the size the storage gave, and leaves no file behind.
