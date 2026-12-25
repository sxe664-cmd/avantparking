-- Staff cannot rename their property. Only the owner's property:add script sets a name.
REVOKE UPDATE (name) ON public.properties FROM parking_app;
