### Changed

- Anthropic Messages, OpenAI Responses and Azure OpenAI Responses requests given a conversation's request body encoding reuse the previous request's encoding of each unchanged message or input item in the same way, except for an Anthropic request with a field the SDK moves out of the body (`betas`, `user_profile_id`, `workspace_id`, `output_format`) ([#7301](https://github.com/bastani-inc/atomic/pull/7301)).
