// What the agent does about each kind of gap. This is the part that is shaped per client and
// per sector: departments, wording and deadlines change, the agent loop does not.

export const DEFAULT_PLAYBOOK = Object.freeze({
  ORDER_NOT_INVOICED: { department: 'finance', title: 'Order not invoiced', ask: 'Confirm whether this should be billed, and raise the invoice if so.', dueDays: 3 },
  ORDER_NOT_DELIVERED: { department: 'operations', title: 'Order not delivered', ask: 'Confirm the delivery status and give a date if it is still open.', dueDays: 2 },
  ORDER_INVOICE_VALUE_MISMATCH: { department: 'finance', title: 'Invoice value differs from order', ask: 'Check the agreed price and correct the invoice or the order.', dueDays: 3 },
  ORDER_INVOICE_QUANTITY_MISMATCH: { department: 'finance', title: 'Invoiced quantity differs from order', ask: 'Check the quantity billed and correct it if needed.', dueDays: 3 },
  ORDER_DELIVERY_QUANTITY_MISMATCH: { department: 'operations', title: 'Delivered quantity differs from order', ask: 'Confirm what was delivered and whether the balance is due.', dueDays: 2 },
  INVOICE_WITHOUT_ORDER: { department: 'sales', title: 'Invoice with no order', ask: 'Find the order behind this invoice or confirm it should be cancelled.', dueDays: 3 },
  DELIVERY_WITHOUT_ORDER: { department: 'operations', title: 'Delivery with no order', ask: 'Find the order behind this delivery.', dueDays: 2 },
  INVOICE_MISSING_ORDER_REFERENCE: { department: 'data', title: 'Invoice missing its order reference', ask: 'Add the order reference at source.', dueDays: 5 },
  DELIVERY_MISSING_ORDER_REFERENCE: { department: 'data', title: 'Delivery missing its order reference', ask: 'Add the order reference at source.', dueDays: 5 },
  MISSING_RECORD_ID: { department: 'data', title: 'Record with no ID', ask: 'Give the record an ID at source.', dueDays: 5 },
  DUPLICATE_RECORD_ID: { department: 'data', title: 'Duplicate record ID', ask: 'Remove the duplicate or correct the ID at source.', dueDays: 5 }
});

export const FALLBACK_PLAY = Object.freeze({ department: 'operations', title: 'Gap to review', ask: 'Review this record and confirm what should happen.', dueDays: 3 });
