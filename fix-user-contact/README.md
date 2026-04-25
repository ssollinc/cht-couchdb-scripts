# Run it like:
```
COUCH_URL=http://user:pass@host:5984 node scripts/fix-missing-contact.js --yha <one-yha-id>
```

**review scripts/missing-contact-cache/<area>/*.json**
```
COUCH_URL=... node scripts/fix-missing-contact.js --apply --yha <one-yha-id>
```

**then bulk:**
```
COUCH_URL=... node scripts/fix-missing-contact.js
COUCH_URL=... node scripts/fix-missing-contact.js --apply
node scripts/fix-missing-contact.js --status
```
