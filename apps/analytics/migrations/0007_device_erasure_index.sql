-- Erasure locates one device across all streams in the PostHog project.
create index devices_by_device on devices(device);
