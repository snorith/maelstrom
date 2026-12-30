Status: done · rev 3 · reviewers: Droid Sonnet 5.5, Droid GLM 5.3 · verification: 81 passed on Node 24 with Foundry 14.365

# Roll and combat review follow-up

- Remove unused stackModifiers, formatBreakdown, formatNamedBreakdown and standalone-only chat flags. Assert real chat flavor, terms, formula and outcomes in tests. Preserve exchange flags and existing chat records.
- Move ranks, named terms, presets and preview into the dependency-free rolls module. Give rollOutcome and preview one shared band definition and make the combat high-roll rule an explicit parameter, preserving Gothic vs Rome/Domesday. Use the same named stacking and physical attribute set in combat.
- Share core-specific roll mode options, normalization and blind-aware evaluation for combat and standalone. Reject unknown attack modes, retain practice, counter and private recipient semantics. Test legacy and modern including single escape of defence speaker aliases.
- Put combat exchange orchestration in documents/combat.mjs alongside actor.mjs. Keep public game.maelstrom entry points and route targeted attacks through the actor. Separate journal access, commits, tracker and notifications into recovery-service.mjs while keeping dialogs in apps. Use a single action registry to drive dispatch and desk buttons. Document ownership in CLAUDE.md.
- Share setting reads and number formatting. Use CHECK_MODES for UI choices and a shared weapon-kind catalogue with Gothic-only firearm filtering at attack and validation. Preserve the free-text weapon schema for old worlds. Use Foundry localization directly and shared string-safe HTML escaping.
- Verify syntax, diff, settings and exports, Node 24 full test suite against installed Foundry 14 and update docs. No live world or v13 installation assumed.

## Review ledger

Plan rev 1. Droid Sonnet 5.5 and GLM 5.3 confirmed the unused code and cleared the plan. Sonnet flagged import updates, keeping Foundry settings outside the pure rules, preserving the non-finite base guard and the edition-specific failure band. GLM confirmed the shared armour list and optional legacy weapon kind. Incorporated these checks. No rejected findings.

Implementation rev 2. Droid Sonnet 5.5 and GLM 5.3 both cleared the staged changes. Sonnet noted the Gothic firearm option now follows sheet order and chat HTML uses Foundry escaping. Both are intentional. GLM described invalid-mode cancellation and non-Gothic firearm rejection as new. The previous validMode and binding guards already enforced these outcomes. Legacy blind mode handling is shared now without assuming a previous gameplay defect.

Host verification covered 81 passing tests, module and test syntax, 15 template actions including core editImage, static translation keys, relative imports, one reader per shared setting and one evaluation helper for six roll sites. Compared 880,400 d100 results against e82c53f for half-point targets 0 through 1100 across standalone and three combat editions. No differences. A stubbed init and item-sheet check verified both choice lists. Live multiplayer and v13 client behavior remain manual checks.

Follow-up rev 3. Use display.mjs for HTML values in actor, sheet and desk, and plain text for the Apply to dialog title. Keep parseRank and MAX_PRESETS private. Move the weapon catalogue to the module root so data contains only schemas. The regression failed at f37d1e4 with literal HTML entities in the title. It also checks that the same name stays escaped in the HTML damage prompt.

Droid Sonnet 5.5 and GLM 5.3 cleared rev 3. Both confirmed the title and HTML content use different rendering paths. The shared wrapper intentionally renders null and undefined as empty strings, including where explicit String conversions previously produced literal text. Verified with Foundry 14.365 utilities, checked both catalogue imports via stubbed initialization and sheet contexts, and confirmed the two private names are absent from the roll exports. Syntax checks and 81 tests passed. No further documentation changes needed. Live multiplayer and v13 remain manual checks.
