# Changelog

## [Unreleased]

### Added

- Initial release. Appends an advisory reminder to a tool result when the model repeats the exact same call with identical arguments at 3, 5, or 8 consecutive repeats. `todo` calls stay transparent, successful `ask_user_question` calls and new user messages reset the chain, and nested tool calls are ignored.
