#!/bin/bash
# The build number of a Faro build (CFBundleVersion of the Mac app and of the iPhone and iPad app): the UTC minute it
# is made in, as YYMMDDHHMM (2611230930 is 23 Nov 2026, 09:30 UTC). Every binary gets a number of its own, and a later
# one always a higher one, with nothing to remember or to commit:
#   - the Mac updater compares (version, build) and takes an equal number for the same app: when the number was the one
#     committed in desktop/package.json, three different builds carried «0.2.0 (4)», and a release with that number would
#     never have been offered to the copies that already had it;
#   - App Store Connect and TestFlight refuse a build whose number is not higher than the last one of that version;
#   - from the number alone, whoever supports an install knows when that binary was made.
# UTC, so a change of time zone or of summer time never makes a later build look older.
#
# Usage: scripts/build-number.sh      (prints the number)
# Used by desktop/scripts/assemble-mac.sh, desktop/scripts/release-mac.sh and mobile/scripts/build-ios-push.sh; each
# takes its own override (FARO_BUILD, IOS_BUILD) before it asks here.
set -euo pipefail
date -u +%y%m%d%H%M
