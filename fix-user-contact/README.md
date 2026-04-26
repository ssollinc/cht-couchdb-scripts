# fix-missing-contact

Repairs Area / user-settings / user docs whose `contact_id` was set to the
leaf-contact creator's person uuid instead of the leaf contact's `_id`.

The `--leaf-contact-type` and `--area-contact-type` flags adapt the script
to whichever CHT hierarchy is in use. The examples below repair a
deployment with `yha` leaves under `health_center` areas.

## Single-record dry-run

```
COUCH_URL=http://user:pass@host:5984 \
  node fix-missing-contact.js \
    --leaf-contact-type yha \
    --area-contact-type health_center \
    --leaf-id <one-leaf-id>
```

Review `missing-contact-cache/<leaf-id>/*.json`, then apply:

```
COUCH_URL=... node fix-missing-contact.js \
    --leaf-contact-type yha \
    --area-contact-type health_center \
    --apply --leaf-id <one-leaf-id>
```

## Bulk

```
COUCH_URL=... node fix-missing-contact.js \
    --leaf-contact-type yha \
    --area-contact-type health_center

COUCH_URL=... node fix-missing-contact.js \
    --leaf-contact-type yha \
    --area-contact-type health_center \
    --apply

node fix-missing-contact.js --status
```

## Username matching

Multi-leaf areas are disambiguated by matching `user-settings.name` against
a username derived from the leaf's `name`. The default rule is
`first_two_lower` (`"Ahmed Mohamed Omar"` → `ahmed_mohamed`). Override
with `--username-rule <preset>`; presets are `first_two_lower`,
`first_last_lower`, `full_lower`, and `name_field`. See `--help` for
details.

## Deprecated

`--yha <id>` is accepted as an alias for `--leaf-id <id>` and prints a
deprecation warning.
