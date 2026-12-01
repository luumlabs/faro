// Loaded before a test file (node --import): every conversation provenance keeps is kept in its compact form, as a very
// long one is, so the tests of address checks run the same cases against it (test/procedencia-compacta.test.ts).
import { keptLimits } from '../src/tools/provenance.ts'

keptLimits.chatText = 0
