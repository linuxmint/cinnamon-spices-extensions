# Source Provenance and Licensing

## Project Origin

Enhanced Cinnamon Panel originated independently through development discussions within ChatGPT.

The project was developed through iterative, human-directed and extensively AI-assisted development sessions. Functional requirements, appearance, usability objectives, development priorities, release criteria and live desktop testing were directed by the project maintainer. No pre-existing Cinnamon extension or third-party application has been identified as the project's original codebase.

## Licensing and Attribution

- **Maintainer:** nowhereman8682
- **Sole human contributor:** nowhereman8682
- **License:** GPL-2.0-or-later

All copyrightable contributions by the project maintainer are licensed under GPL-2.0-or-later. The project is distributed under GPL-2.0-or-later to the extent that the applicable licensing rights are held. The full license text is included with the source code and distributed extension.

## Artificial Intelligence Assistance

ChatGPT was used for source code generation, implementation, debugging, documentation, packaging and test development. Development priorities and release decisions remain under human direction. No AI service is required during normal application operation.

## Third-Party Components

Enhanced Cinnamon Panel interfaces with system-provided Cinnamon and Linux libraries. No third-party libraries are intentionally bundled with the extension. No intentionally copied third-party implementation has been identified during source review. This does not constitute comprehensive legal clearance or a guarantee against similarities to independently developed software. Any subsequently identified third-party material will be reviewed for license compatibility and appropriate attribution.

## Project Independence

Enhanced Cinnamon Panel is an independent project and is not affiliated with or endorsed by OpenAI, Cinnamon or Linux Mint.

---

## Historical Provenance Register

Earlier private-development and pending-maintainer-confirmation wording is historical; the current statement above supersedes it. Other historical observations and limitations remain applicable.

# Submission candidate provenance update

The original v0.2.5 was publicly released independently. The historical register below is preserved as evidence; its private-candidate wording describes the earlier development state. The current Spices candidate removes project-specific JSON migration code and adds an original geometric icon generated for this candidate using Pillow. No third-party image or implementation was intentionally incorporated in these changes. Historical ownership and attribution have not been cleared. Do not submit until the maintainer resolves these questions.

---

# Source provenance and licensing — preliminary register

This is a private development candidate, not an open-source release or a legal clearance. Intended public model: free software, no telemetry, no runtime AI, no paid features. Maintainer-approved license: GPL-2.0-or-later for material the project has rights to license. License text and SPDX notices included in 0.2.2. Copyright holder(s), public maintainer and third-party attribution must be confirmed before publication.

| Component | Observed provenance / status |
|---|---|
| JavaScript taskbar and CSS | Inherited from project development releases through 0.2.0; human-directed, extensively AI-assisted implementation. Uses Cinnamon/CJS interfaces. No copied external implementation has been established by this review; absence of a notice is not proof of original authorship. |
| Settings and metadata | Inherited local project configuration; Cinnamon schema conventions. |
| Python CLI and shell packaging | Inherited project utilities; version metadata cleanup in 0.2.1. |
| Tests | Inherited project mocks and Python recovery tests; expanded in 0.2.1. |
| Developer documentation and POT generator | Added during the 0.2.1 maintenance work. |
| Runtime libraries | Cinnamon/CJS, Clutter, St, Cairo, Meta, GLib and Python GI are system-provided; no third-party libraries bundled in the source archive. |

The original 0.2.0 archive was checksum-verified before changes. Source inspection and inherited release history do not establish rights to all past generated or adapted code. Review historical releases and development records for copied/adapted snippets; compare suspicious sections against upstream and verify license compatibility. Record attribution and copyright notices, resolve remaining copyright ownership and attribution before publishing. Do not claim independent human code review or official Cinnamon approval.

References for future review: https://github.com/linuxmint/cinnamon ; https://github.com/linuxmint/cinnamon-spices-extensions ; https://www.gnu.org/licenses/old-licenses/gpl-2.0.html .

0.2.2 review: inspected the 0.2.1 archive and settings implementation at Cinnamon 6.6.9; UUID migration uses the documented implementation paths and checksum rather than copying upstream code. No external source incorporated in this change. Historical provenance clearance remains incomplete; the maintainer handle is not a verified copyright holder.

0.2.3: lifecycle cleanup uses the existing Cinnamon SignalManager interface following inspection of issue #13956 and the 6.6.9 popupMenu.js and signalManager.js interfaces. No upstream implementation was imported. Historical attribution review remains preliminary. Subsequent live performance verification is documented in PERFORMANCE.md in the repository; it does not establish copyright clearance.

0.2.4: reviewed Cinnamon 6.6.9 Grouped Window List, Panel Launchers, panel, applet manager, tooltips and settings implementation interfaces. New code uses these existing interfaces without importing upstream implementations. Native pins are read from live applet settings; temporary actors are extension-owned. The visibility migration is project-specific. Live testing and final historical attribution remain outstanding.

0.2.5: project-specific group positioning, default settings and migration extensions; no upstream implementation imported.

0.2.6: project-specific suspension and resumption of owned runtime resources during panel editing; no upstream implementation intentionally imported.
