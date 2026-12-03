# Assigned-bib read snapshot

Checkpoint lookup reads event scope, current account and organizer access, the station assignment, frozen roster ownership and visits within one short MySQL Repeatable Read snapshot. The snapshot can reflect the last committed state while an administrative transaction is still open. Subsequent observation submission and offline permit issuance retain their own live authorization and lifecycle checks.

The matched local 1,000-runner comparison measured station lookup p95 of 308.3 ms on the existing implementation and 23.5 ms with this change, about a 92.4% reduction. Station lookup is separate from the Race Control exact-bib search acceptance gate. The snapshot-only run still exceeded the Operations API p95 gate.
