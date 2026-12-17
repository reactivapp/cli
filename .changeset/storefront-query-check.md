---
"@reactivapp/cli": minor
---

`reactiv app submit` now checks the Storefront API queries in `src/`. Each query must be a `gql` template with nothing inserted and each `createStorefrontClient` must name a plain quarterly `apiVersion`; the queries are then validated against Shopify's published schema for that version. An invalid query or an unpublished version stops the submit, a deprecated field is a warning, and when the schema cannot be fetched the submit continues with a note. Projects that do not import the Storefront library are not affected.
