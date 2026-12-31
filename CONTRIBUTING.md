# Working on the project

1. Read the [contract](docs/contract.md) and name the behaviour you are changing.
2. Add a failing test that states the expected result, with a negative case for anything that validates or refuses.
3. Keep demo and test code (`demo/`, `fixtures/`) out of `src/`.
4. Run `npm run check`, `npm test` and `npm run demo -- --exit`.
5. Update the README guarantees and limits when behaviour changes.

Use synthetic data only, and add a dependency only for a documented need. This is a portfolio project, not a supported product.
