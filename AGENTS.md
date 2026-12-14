# Muse Clone contributor notes

Develop changes in `cypggs/muse-clone-oss` on branches based on `main`. Keep the clean public history independent of private repositories.

Read [HANDOFF.md](HANDOFF.md) first. It covers local setup, the browser state machine, secure login, tests and deployment. Check the working tree and current branch before changing files. Use the code and tests to resolve differences with historical design notes.

- Keep credentials, cookies, production profiles, chat data and machine-specific configuration out of commits, test fixtures and logs.
- Update the relevant shared contract when changing an API or socket message. Add a regression test for the observed failure.
- Run `bash scripts/check.sh` after installing the three packages. For browser changes include the offline Chromium tests described in the handoff.
- A release can interrupt active tasks. Check the live queue before deploying and preserve the previous images and state.
