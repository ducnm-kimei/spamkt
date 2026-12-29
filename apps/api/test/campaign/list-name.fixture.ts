// S35-01d: the staff list name rule and the greeting name, one row per shape of a customer.
// The blank code is a tab: the DB CHECK refuses a space-only code but not other white space.
export const LIST_NAME_CASES = [
  {
    key: 'alias wins over the code',
    values: ['Alias Bay', 'Nguyen An', null, 'KH-ALIAS'],
    name: 'Alias Bay',
    greetingName: 'Nguyen An',
  },
  {
    key: 'code and full name',
    values: [null, 'Tran Binh', 'Zalo Binh', 'KH-FULL'],
    name: 'KH-FULL - Tran Binh',
    greetingName: 'Tran Binh',
  },
  {
    key: 'code and Zalo name',
    values: [null, null, 'Zalo Chi', 'KH-DISPLAY'],
    name: 'KH-DISPLAY - Zalo Chi',
    greetingName: 'Zalo Chi',
  },
  {
    key: 'code only',
    values: [null, null, null, 'KH-ONLY'],
    name: 'KH-ONLY',
    greetingName: 'Quý khách',
  },
  {
    key: 'blank code',
    values: [null, 'Le Dung', null, '\t'],
    name: 'Le Dung',
    greetingName: 'Le Dung',
  },
  {
    key: 'phone in the name',
    values: [null, 'Goi 0912345123', null, 'KH-PHONE'],
    name: 'KH-PHONE - Goi 09xx xxx 123',
    greetingName: 'Quý khách',
  },
] as const;

/** `$1` is the customer id, `$2..$5` the case `values`. */
export const SET_LIST_NAME = `UPDATE customers
  SET nickname = $2, full_name = $3, display_name = $4, customer_code = $5 WHERE id = $1`;

/** Stored values that must not show up for a row outside customer.view (the alias case aside). */
export const HIDDEN_NAME_PARTS =
  /Alias Bay|Nguyen An|KH-|Tran Binh|Zalo Binh|Zalo Chi|Le Dung|0912345123|Goi /;
