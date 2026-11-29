package media

// fileID and keyword are SQL expressions supplied by gallery queries. The
// search text itself is always bound as a parameter, never interpolated here.
// Matching an album only selects a candidate; each displayed file must match too.
// Legacy files without a title or relative name retain their displayed source
// title as a fallback; it never broadens files that have their own names.
func galleryFileKeywordSQL(fileID, keyword string) string {
	return `EXISTS(SELECT 1 FROM media_file searched
 LEFT JOIN profiles searched_profile ON searched_profile.id=searched.profile_id
 LEFT JOIN platform searched_platform ON searched_platform.id=searched.platform_id
 WHERE searched.id=` + fileID + ` AND (
 instr(lower(coalesce(searched.title,'')||' '||coalesce(searched.relative_path,'')||' '||CASE WHEN coalesce(searched.title,'')='' AND coalesce(searched.relative_path,'')='' THEN (SELECT coalesce(nullif(custom_title,''),source_title,'') FROM media WHERE id=searched.media_id) ELSE '' END||' '||coalesce(searched_profile.owner_name,searched_profile.owner_id,'')||' '||coalesce(searched_platform.name,'')),lower(` + keyword + `))>0
 OR EXISTS(SELECT 1 FROM media_tag mt JOIN tag t ON t.id=mt.tag_id WHERE mt.media_id=searched.media_id AND instr(lower(t.name),lower(` + keyword + `))>0)))`
}
