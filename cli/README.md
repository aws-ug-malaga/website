# awsugm

AWS User Group Málaga in your terminal: upcoming meetups, search across past talks, live Q&A with voting, raffles and talk proposals. No dependencies. Needs Node 20 or later.

```bash
git clone https://github.com/hugojm/aws-ug-malaga-website && cd aws-ug-malaga-website/cli
npm link        # then: awsugm   (or run without installing: node bin/awsugm.mjs)
```

```text
awsugm                         Boqui and the next meetup
awsugm events [--past|--all]   awsugm event <id>   awsugm search <topic>   awsugm stats
awsugm join <CODE> [--name ..] awsugm ask "..."    awsugm questions [--watch]
awsugm vote <id>               awsugm raffle       awsugm propose
awsugm config lang es|en       awsugm admin help   (organisers)
```

`--json` prints the raw API response, for scripts and agents. Output is in Spanish by default, or English with `--lang en`, `awsugm config lang en` or an English `$LANG`. Set `NO_COLOR=1` to turn colours off.

Configuration lives in `~/.config/awsugm/config.json` (mode 0600). It holds an anonymous attendee id (the API stores only a hash of it), your name if you give one, the session you joined, and the organiser token if you are one. `AWSUGM_API` and `AWSUGM_CONFIG_DIR` override the API URL and the config folder.

Tests: `node --test cli/test/*.test.mjs` runs the real binary against the API router in-process.
