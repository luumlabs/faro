export default {
  deliveryPending: 'Result saved. Delivery is still pending and Faro will retry it; do not repeat the work.',
  questionPending: 'Question saved. Delivery is still pending and Faro will retry it; end this turn and wait for the answer.',
  mayHaveActed: 'It had already acted outside Faro: part of it may have been done. Check before repeating it.',
  lockedWhileActing: 'The Mac screen locked while it was acting: it is not repeated. Check what it got to do.',
  leEncargoANameSlice: 'Assigned {name}: “{slice}”',
  // What carries her bank data reaches only the main agent (services/bank-context.ts bankRefusal).
  llevaDatosDelBanco: 'This conversation carries bank data (balances or transactions) and {name} has no access to it. Hand it over from a conversation without bank data.',
  resultadoConDatosDelBanco: 'The result carries bank data and {name} has no access to it.',
}
