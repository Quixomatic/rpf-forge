# Changelog

All notable changes to @quixomatic/rpf-forge. The public rpf packages are released in lockstep:
every release round gives all of them the same version.

## Unreleased

- React Portal sign-in on the welcome page and in Settings › Instances: the first, recommended sign-in choice takes
  only the instance (the name fills in from it) and shows the built-in client's facts (client ID, no secret, PKCE, the
  loopback redirect) instead of fields. Before saving, Forge asks the instance (`profiles.checkOAuthClient`); without
  React Portal's client it explains why and moves to "Browser OAuth (your client)", where the client ID is now
  required. The other kinds are unchanged; cards name the built-in client "React Portal sign-in".

## 1.0.0 (unreleased)

- First release as its own repository, split out of the React Portal tooling with its history. Earlier changes are in
  the history of this repository and in [rpf's changelog](https://github.com/Quixomatic/rpf-cli/blob/main/CHANGELOG.md).
