-- Georgian machine translations (MyMemory, via backfill-db-translations.js)
-- came back capitalised with Mtavruli letters (e.g. "Აქსესუარების მონტაჟი").
-- Georgian has no capitalisation in running text, so these render wrongly.
-- Maps Mtavruli U+1C90-U+1CBF to Mkhedruli U+10D0-U+10FF. Idempotent.
update public.service_categories
   set name_translations = jsonb_set(name_translations, '{ka}', to_jsonb(translate(name_translations->>'ka', 'ᲐᲑᲒᲓᲔᲕᲖᲗᲘᲙᲚᲛᲜᲝᲞᲟᲠᲡᲢᲣᲤᲥᲦᲧᲨᲩᲪᲫᲬᲭᲮᲯᲰᲱᲲᲳᲴᲵᲶᲷᲸᲹᲺᲽᲾᲿ', 'აბგდევზთიკლმნოპჟრსტუფქღყშჩცძწჭხჯჰჱჲჳჴჵჶჷჸჹჺჽჾჿ')))
 where name_translations->>'ka' ~ '[Ა-Ჿ]';

update public.services
   set title_translations = jsonb_set(title_translations, '{ka}', to_jsonb(translate(title_translations->>'ka', 'ᲐᲑᲒᲓᲔᲕᲖᲗᲘᲙᲚᲛᲜᲝᲞᲟᲠᲡᲢᲣᲤᲥᲦᲧᲨᲩᲪᲫᲬᲭᲮᲯᲰᲱᲲᲳᲴᲵᲶᲷᲸᲹᲺᲽᲾᲿ', 'აბგდევზთიკლმნოპჟრსტუფქღყშჩცძწჭხჯჰჱჲჳჴჵჶჷჸჹჺჽჾჿ')))
 where title_translations->>'ka' ~ '[Ა-Ჿ]';

update public.services
   set description_translations = jsonb_set(description_translations, '{ka}', to_jsonb(translate(description_translations->>'ka', 'ᲐᲑᲒᲓᲔᲕᲖᲗᲘᲙᲚᲛᲜᲝᲞᲟᲠᲡᲢᲣᲤᲥᲦᲧᲨᲩᲪᲫᲬᲭᲮᲯᲰᲱᲲᲳᲴᲵᲶᲷᲸᲹᲺᲽᲾᲿ', 'აბგდევზთიკლმნოპჟრსტუფქღყშჩცძწჭხჯჰჱჲჳჴჵჶჷჸჹჺჽჾჿ')))
 where description_translations->>'ka' ~ '[Ა-Ჿ]';
