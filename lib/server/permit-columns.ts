// The permit columns that may leave the database. Older permits still store room, color and phone,
// so never select every column of a permit that is sent to a browser.
export const PERMIT_COLUMNS = "id,code,plate,make,email,mode,status,source,starts_at,ends_at,created_by,created_at,cancelled_at,cancel_reason";
