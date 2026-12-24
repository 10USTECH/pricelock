# Conformance checklist

**This is a conformance checklist, not a certification.**

Six questions to put to any ordering platform, website builder or agency that publishes your menu prices. Passing them all does not certify anything; a "no" or "we don't know" tells you where a wrong price can get through.

If a platform draws the menu live from the POS there may be no build step. Skip the first question and answer the rest.

## The checklist

- [ ] **Does the static page price match the POS catalog price at build time?**
  - How to verify: export the catalog just before a build and compare every price in the built HTML with it, item by item.
- [ ] **Does it match at deploy time?**
  - How to verify: after a deploy, fetch the public page (not the build folder) and compare it with a fresh catalog export.
- [ ] **Does it match after a POS price change, and how is that detected?**
  - How to verify: change one item's price in the POS, leave the site alone, and record what notices, how long it takes, and who is told.
- [ ] **Is there an offline check that fails CI on mismatch?**
  - How to verify: on a branch, edit one price in the HTML by hand; the build should fail, with no network access, and publishing should be blocked.
- [ ] **Is the price keyed by catalog item id (not by display name)?**
  - How to verify: give two items the same name and different prices (a lunch and a dinner portion) and confirm each page row shows its own price.
- [ ] **Does the price in the structured data (JSON-LD) match the price people see?**
  - How to verify: view the page source, find the `application/ld+json` block, and compare its prices with the visible ones.

## How pricelock answers

| Question | Answer | Why |
|---|---|---|
| Match at build time | Yes, if you run it | `bake-prices --check` compares the pages with the catalog file it is given. It cannot tell whether that file is current. |
| Match at deploy time | **No** | Every check reads files on disk. Nothing here fetches the published page. |
| Match after a POS change | **Only when someone looks** | A fresh feed plus `--check` finds the change. Nothing runs on a schedule and nobody is alerted. |
| Offline check that fails CI | Yes | Runs in this repo's CI on the demo. On your site it blocks a deploy only if your pipeline runs it. |
| Keyed by catalog item id | Yes | A name shared by two items is refused unless the menu section settles which one is meant. |
| JSON-LD matches visible price | Yes | Price and currency are checked for every item that carries a catalog id. |

The full list of what is and is not checked is in [`GUARANTEES.md`](GUARANTEES.md).
