// Decoration tags applied by ssd-decoration-proxy to toplevels.
//
// The tags are protocol constants shared by the Shell frame, the CSD rounder,
// the tracker and the disable guard. They live in core/ so importing a tag
// never drags in Frame, its view or its effects.

export const TAG_SSD = 'ssd-frame:ssd';
export const TAG_CSD = 'ssd-frame:csd';
export const TAG_NONE = 'ssd-frame:none';
