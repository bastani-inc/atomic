### Fixed

- Completion notices that arrive while the model is answering, together or one by one, cost one more model request, not one each, unless another queued message arrives between them. Each notice's hidden message used to be read at its own boundary, so N notices made N requests with the whole context. Notices a restart left unread are also read in one request ([#7259](https://github.com/bastani-inc/atomic/pull/7259))
