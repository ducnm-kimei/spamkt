/** RFC 9562 UUID (versions 1–8, RFC variant), as the API generates them. One definition for the
 * service worker (click targets) and /push-check (`?id=`), so both accept exactly the same ids.
 * No imports: the worker bundle stays free of app code. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
