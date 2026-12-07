### Fixed

- A download from S3, Azure Blob Storage or Google Cloud Storage refuses an object whose reported size isn't a whole number of bytes, such as a negative, fractional or out-of-range size from a damaged answer, before downloading anything. A download in ranges no longer builds a list of every range of the object up front.
