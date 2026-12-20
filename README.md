# Source of Tab's earlier contract builds

Each folder here is the complete contract source that one or more earlier builds of Tab were stored from.
The contracts that run today are built from the main branch; this tag is only for the code ids they replaced, and for the probe.

`codes.tsv` lists each code id with its network, contract, SHA-256 and folder.

From a clone of this repository with the main branch checked out, one command rebuilds a code id and compares it with that hash and with the chain:

```sh
bash contracts/scripts/rebuild-code.sh 8
```
