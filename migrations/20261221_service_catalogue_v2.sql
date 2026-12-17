-- Service categories & pricing (MVP developer brief, Dec 2026).
--
-- * 16 existing + 6 recommended main categories; each has a short list of
--   SUGGESTED services (child rows). Suggestions are optional: providers add
--   them, or their own custom services, with a price each, inside ONE listing.
-- * Every main category becomes one-listing style (is_standalone = true).
-- * Nothing is deleted. Old rows are hidden with is_active = false, so old
--   bookings and listings keep their links.
-- * Listings on a sub-category, or on a category that is being folded into
--   another, move to the right main category.
--
-- Idempotent: safe to run more than once. Run it in the Supabase SQL editor,
-- then deploy the backend (it hides is_active = false rows).

alter table public.service_categories
  add column if not exists is_active boolean not null default true;

do $$
declare
  catalogue jsonb := $json$[
  {"name":"Activity Partners","ka":"პარტნიორები აქტივობებისთვის","ru":"Партнёры для активностей","subs":[
    ["Gym partner","სპორტდარბაზის პარტნიორი","Партнёр по спортзалу"],
    ["Walking or hiking partner","სასეირნო ან ლაშქრობის პარტნიორი","Партнёр для прогулок и походов"],
    ["Study partner","სასწავლო პარტნიორი","Партнёр по учёбе"],
    ["City exploration","ქალაქის დათვალიერება","Знакомство с городом"],
    ["Social activities","სოციალური აქტივობები","Совместный досуг"]]},
  {"name":"Baby sitters","ka":"ძიძები","ru":"Няни","subs":[
    ["Hourly babysitting","საათობრივი ძიძა","Почасовая няня"],
    ["Evening babysitting","საღამოს ძიძა","Вечерняя няня"],
    ["After-school care","სკოლის შემდგომი მოვლა","Присмотр после школы"],
    ["Regular childcare","რეგულარული ბავშვის მოვლა","Регулярный уход за ребёнком"]]},
  {"name":"Cleaning Services","ka":"დალაგების მომსახურება","ru":"Услуги уборки","subs":[
    ["Standard home cleaning","სახლის სტანდარტული დალაგება","Стандартная уборка дома"],
    ["Deep cleaning","გენერალური დალაგება","Генеральная уборка"],
    ["Move-in / move-out cleaning","დალაგება შესვლისას / გასვლისას","Уборка при въезде / выезде"],
    ["Office cleaning","ოფისის დალაგება","Уборка офиса"],
    ["Laundry & ironing","რეცხვა და დაუთოება","Стирка и глажка"],
    ["Sofa / carpet cleaning","დივნის / ხალიჩის წმენდა","Чистка диванов / ковров"]]},
  {"name":"Communication & Language","ka":"კომუნიკაცია და ენა","ru":"Коммуникация и языки","subs":[
    ["Document translation","დოკუმენტის თარგმნა","Перевод документов"],
    ["Certified translation / notarisation assistance","დამოწმებული თარგმანი / ნოტარიული დახმარება","Заверенный перевод / помощь с нотариусом"],
    ["Interpretation","ზეპირი თარგმანი","Устный перевод"],
    ["Appointment or phone-call assistance","დახმარება ვიზიტებსა და სატელეფონო ზარებში","Помощь на встречах и со звонками"]]},
  {"name":"Electrical","ka":"ელექტრიკოსი","ru":"Электрика","subs":[
    ["Electrical fault diagnosis","ელექტრო გაუმართაობის დიაგნოსტიკა","Диагностика электронеисправностей"],
    ["Light fitting installation","სანათის მონტაჟი","Установка светильников"],
    ["Socket / switch repair","როზეტის / ჩამრთველის შეკეთება","Ремонт розеток / выключателей"],
    ["Wiring repair","გაყვანილობის შეკეთება","Ремонт проводки"]]},
  {"name":"Event & Lifestyle","ka":"ღონისძიებები და ცხოვრების სტილი","ru":"Мероприятия и лайфстайл","subs":[
    ["Event planning","ღონისძიების დაგეგმვა","Организация мероприятий"],
    ["Decorations","დეკორაცია","Оформление и декор"],
    ["DJ / entertainment","DJ / გართობა","DJ / развлечения"],
    ["Cakes & desserts","ტორტები და დესერტები","Торты и десерты"],
    ["Tailoring / alterations","კერვა / ტანსაცმლის გადაკეთება","Пошив / подгонка одежды"]]},
  {"name":"Grocery Shoppers & Runners","ka":"საყიდლები და დავალებები","ru":"Покупки и поручения","subs":[
    ["Grocery shopping","პროდუქტების ყიდვა","Покупка продуктов"],
    ["Pharmacy pickup","აფთიაქიდან წამოღება","Забрать из аптеки"],
    ["Parcel pickup / delivery","ამანათის წამოღება / მიტანა","Забрать / доставить посылку"],
    ["General errands","სხვადასხვა დავალება","Разные поручения"]]},
  {"name":"Hairdressing / Braiding / Barbers","ka":"თმის სტილისტები / ნაწნავები / ბარბერები","ru":"Парикмахеры / косы / барберы","subs":[
    ["Haircuts","თმის შეჭრა","Стрижки"],
    ["Braids / twists","ნაწნავები / ტვისტები","Косы / твисты"],
    ["Wig installation","პარიკის დამაგრება","Установка парика"],
    ["Wash & styling","დაბანა და დავარცხნა","Мытьё и укладка"],
    ["Hair colouring","თმის შეღებვა","Окрашивание волос"],
    ["Beard grooming","წვერის მოვლა","Уход за бородой"]]},
  {"name":"Makeup Artists","ka":"ვიზაჟისტები","ru":"Визажисты","subs":[
    ["Everyday makeup","ყოველდღიური მაკიაჟი","Повседневный макияж"],
    ["Event makeup","ღონისძიების მაკიაჟი","Макияж для мероприятий"],
    ["Bridal makeup","საქორწილო მაკიაჟი","Свадебный макияж"],
    ["Makeup lessons","მაკიაჟის გაკვეთილები","Уроки макияжа"]]},
  {"name":"Nail Techs","ka":"ფრჩხილის ოსტატები","ru":"Мастера маникюра","subs":[
    ["Manicure","მანიკური","Маникюр"],
    ["Pedicure","პედიკური","Педикюр"],
    ["Gel / shellac polish","გელ-ლაქი / შელაკი","Гель-лак / шеллак"],
    ["Acrylic / gel extensions","აკრილის / გელის დაგრძელება","Наращивание акрилом / гелем"],
    ["Nail art","ფრჩხილის დიზაინი","Дизайн ногтей"],
    ["Removal","საფარის მოხსნა","Снятие покрытия"]]},
  {"name":"Personal Chef","ka":"პირადი შეფ-მზარეული","ru":"Личный повар","subs":[
    ["Home cooking","სახლში მომზადება","Домашняя готовка"],
    ["Meal preparation","კერძების მომზადება","Приготовление блюд"],
    ["Weekly meal prep","კვირის კერძების მომზადება","Готовка на неделю"],
    ["Small-event catering","მცირე ღონისძიების კეიტერინგი","Кейтеринг для небольших мероприятий"]]},
  {"name":"Pet Sitters","ka":"შინაური ცხოველების მომვლელები","ru":"Присмотр за питомцами","subs":[
    ["Dog walking","ძაღლის გასეირნება","Выгул собак"],
    ["Home visits & feeding","სახლში ვიზიტი და კვება","Визиты на дом и кормление"],
    ["Overnight pet sitting","ცხოველის ღამის მოვლა","Ночной присмотр за питомцем"],
    ["Pet boarding","ცხოველის დროებითი განთავსება","Передержка питомцев"],
    ["Grooming","გრუმინგი","Груминг"]]},
  {"name":"Plumbing","ka":"სანტექნიკა","ru":"Сантехника","subs":[
    ["Leak repair","გაჟონვის შეკეთება","Устранение протечек"],
    ["Blocked drains","გაჭედილი კანალიზაცია","Засоры в канализации"],
    ["Tap / toilet repair","ონკანის / უნიტაზის შეკეთება","Ремонт крана / унитаза"],
    ["Shower installation","საშხაპის მონტაჟი","Установка душа"],
    ["Plumbing inspection","სანტექნიკის შემოწმება","Осмотр сантехники"]]},
  {"name":"Relocation Service","ka":"რელოკაციის მომსახურება","ru":"Услуги релокации","subs":[
    ["Apartment search assistance","ბინის ძებნაში დახმარება","Помощь в поиске квартиры"],
    ["Arrival orientation","ადაპტაცია ჩამოსვლისას","Ориентация по приезде"],
    ["Visa / residence permit assistance","ვიზის / ბინადრობის ნებართვის დახმარება","Помощь с визой / ВНЖ"],
    ["Document preparation","დოკუმენტების მომზადება","Подготовка документов"],
    ["Banking / administrative guidance","საბანკო / ადმინისტრაციული კონსულტაცია","Помощь с банком и администрацией"],
    ["Roommate matching","თანამცხოვრების მოძებნა","Поиск соседа по квартире"]]},
  {"name":"Tech & Digital Help","ka":"ტექნიკური და ციფრული დახმარება","ru":"Техническая и цифровая помощь","subs":[
    ["Laptop / phone repair","ლეპტოპის / ტელეფონის შეკეთება","Ремонт ноутбуков / телефонов"],
    ["Software setup","პროგრამების დაყენება","Настройка программ"],
    ["Wi-Fi setup","Wi-Fi-ის დაყენება","Настройка Wi-Fi"],
    ["Graphic design","გრაფიკული დიზაინი","Графический дизайн"],
    ["Website help","დახმარება ვებსაიტთან","Помощь с сайтом"],
    ["Social media support","სოციალური მედიის მართვა","Ведение соцсетей"]]},
  {"name":"Tour guide","ka":"გიდი","ru":"Гид","subs":[
    ["City walking tours","ქალაქის საფეხმავლო ტურები","Пешеходные экскурсии по городу"],
    ["Day trips","ერთდღიანი ტურები","Однодневные поездки"],
    ["Cultural tours","კულტურული ტურები","Культурные туры"],
    ["Private tours","კერძო ტურები","Индивидуальные туры"],
    ["Hiking tours","სალაშქრო ტურები","Походные туры"]]},
  {"name":"Photography & Videography","ka":"ფოტო და ვიდეო გადაღება","ru":"Фото- и видеосъёмка",
   "loc":["Out Service (OS)","Home Service (HS)"],"subs":[
    ["Portraits","პორტრეტები","Портреты"],
    ["Graduation shoots","გამოსაშვები ფოტოსესია","Выпускные фотосессии"],
    ["Event photography","ღონისძიების ფოტოგადაღება","Съёмка мероприятий"],
    ["Video shoots","ვიდეოგადაღება","Видеосъёмка"],
    ["Photo / video editing","ფოტო / ვიდეო მონტაჟი","Обработка фото / монтаж видео"]]},
  {"name":"Tutoring & Academic Support","old":["Tutors"],"ka":"რეპეტიტორობა და სასწავლო დახმარება","ru":"Репетиторство и помощь в учёбе",
   "loc":["Online","In-Person"],"subs":[
    ["Subject tutoring","საგნობრივი რეპეტიტორობა","Репетиторство по предметам"],
    ["Georgian lessons","ქართულის გაკვეთილები","Уроки грузинского"],
    ["English lessons","ინგლისურის გაკვეთილები","Уроки английского"],
    ["Other language lessons","სხვა ენის გაკვეთილები","Уроки других языков"],
    ["Exam preparation","გამოცდისთვის მომზადება","Подготовка к экзаменам"]]},
  {"name":"Fitness & Wellness","old":["Health & Wellness"],"ka":"ფიტნესი და კეთილდღეობა","ru":"Фитнес и велнес",
   "loc":["Home Service (HS)","Out Service (OS)","Online"],"subs":[
    ["Personal training","პერსონალური ვარჯიში","Персональные тренировки"],
    ["Group fitness","ჯგუფური ფიტნესი","Групповой фитнес"],
    ["Yoga / Pilates","იოგა / პილატესი","Йога / пилатес"],
    ["Non-medical massage","არასამედიცინო მასაჟი","Немедицинский массаж"]]},
  {"name":"Handyman & Appliance Repairs","old":["Handyman"],"ka":"ხელოსანი და ტექნიკის შეკეთება","ru":"Мастер на час и ремонт техники",
   "loc":["Home Service (HS)"],"subs":[
    ["Furniture assembly","ავეჯის აწყობა","Сборка мебели"],
    ["Minor home repairs","სახლის მცირე შეკეთება","Мелкий ремонт дома"],
    ["Appliance repair","საყოფაცხოვრებო ტექნიკის შეკეთება","Ремонт бытовой техники"],
    ["Lock / door repair","საკეტის / კარის შეკეთება","Ремонт замков / дверей"],
    ["Heating / boiler servicing","გათბობის / ქვაბის მომსახურება","Обслуживание отопления / котла"],
    ["Painting","შეღებვა","Покраска"]]},
  {"name":"Transportation & Moving","old":["Movers"],"ka":"ტრანსპორტი და გადაზიდვა","ru":"Транспорт и переезд",
   "loc":["Home Service (HS)","Out Service (OS)"],"subs":[
    ["Airport transfers","აეროპორტის ტრანსფერი","Трансфер в аэропорт и из"],
    ["Apartment moving","ბინის გადაზიდვა","Квартирный переезд"],
    ["Furniture transport","ავეჯის გადაზიდვა","Перевозка мебели"],
    ["Packing & loading","შეფუთვა და დატვირთვა","Упаковка и погрузка"],
    ["Private driver","პირადი მძღოლი","Личный водитель"]]},
  {"name":"Lashes & Brows","ka":"წამწამები და წარბები","ru":"Ресницы и брови",
   "loc":["Home Service (HS)","Out Service (OS)"],"subs":[
    ["Lash extensions","წამწამების დაგრძელება","Наращивание ресниц"],
    ["Lash lift","წამწამების ლიფტინგი","Ламинирование ресниц"],
    ["Brow shaping","წარბების ფორმირება","Коррекция бровей"],
    ["Brow tinting","წარბების შეღებვა","Окрашивание бровей"],
    ["Lash removal","წამწამების მოხსნა","Снятие ресниц"]]}
  ]$json$;
  -- Main categories folded into another one (their listings move there).
  folds jsonb := $json${
    "Laundry & Ironing": "Cleaning Services",
    "Painter": "Handyman & Appliance Repairs",
    "Roommate Matching Help": "Relocation Service",
    "Event Companions": null
  }$json$;
  c jsonb;
  s jsonb;
  main_id uuid;
  sub_id uuid;
  target_id uuid;
  fold record;
begin
  for c in select * from jsonb_array_elements(catalogue) loop
    main_id := null;
    select id into main_id
      from public.service_categories
     where parent_category_id is null
       and (name = c->>'name' or name in (select jsonb_array_elements_text(coalesce(c->'old', '[]'::jsonb))))
     order by (name = c->>'name') desc
     limit 1;

    if main_id is null then
      insert into public.service_categories (name, is_standalone, is_active)
      values (c->>'name', true, true)
      returning id into main_id;
    end if;

    update public.service_categories
       set name = c->>'name',
           is_standalone = true,
           is_active = true,
           name_translations = case when c ? 'ka'
             then coalesce(name_translations, '{}'::jsonb) || jsonb_build_object('ka', c->>'ka', 'ru', c->>'ru')
             else name_translations end,
           location_options = coalesce(location_options,
             (select array_agg(x) from jsonb_array_elements_text(coalesce(c->'loc', '["Home Service (HS)","Out Service (OS)"]'::jsonb)) x))
     where id = main_id;

    -- Suggestions: hide the old list, then bring back / add the brief's list.
    update public.service_categories set is_active = false where parent_category_id = main_id;

    for s in select * from jsonb_array_elements(c->'subs') loop
      sub_id := null;
      select id into sub_id
        from public.service_categories
       where parent_category_id = main_id and lower(name) = lower(s->>0)
       limit 1;
      if sub_id is null then
        insert into public.service_categories (name, parent_category_id, is_standalone, is_active, name_translations)
        values (s->>0, main_id, false, true, jsonb_build_object('ka', s->>1, 'ru', s->>2));
      else
        update public.service_categories
           set name = s->>0, is_active = true,
               name_translations = coalesce(name_translations, '{}'::jsonb) || jsonb_build_object('ka', s->>1, 'ru', s->>2)
         where id = sub_id;
      end if;
    end loop;
  end loop;

  -- Listings that were filed under the wrong sub-category.
  update public.services set category_id = (select id from public.service_categories where parent_category_id is null and name = 'Photography & Videography')
   where id = '09fe0f3f-d2e9-46e8-a0d5-968c0770a601';            -- "Old Town portrait shoot" (was Event Planner)
  update public.services set category_id = (select id from public.service_categories where parent_category_id is null and name = 'Tutoring & Academic Support')
   where id in ('a6420783-6fc9-4925-8c98-c8ea5484d80d', '8ab027b8-e7e5-4395-a869-ec3e2c82aa88',   -- maths & physics tutoring
                '8551f366-3be5-45d3-b447-392f5ddf0c52', '0473b11c-f054-468a-a5ee-2315bc585b64');  -- English lessons for kids

  -- Folded main categories: move their listings, hide them and their children.
  for fold in select key as old_name, value as new_name from jsonb_each_text(folds) loop
    main_id := null; target_id := null;
    select id into main_id from public.service_categories where parent_category_id is null and name = fold.old_name limit 1;
    continue when main_id is null;
    if fold.new_name is not null then
      select id into target_id from public.service_categories where parent_category_id is null and name = fold.new_name limit 1;
      if target_id is not null then
        update public.services set category_id = target_id
         where category_id = main_id
            or category_id in (select id from public.service_categories where parent_category_id = main_id);
      end if;
    end if;
    update public.service_categories set is_active = false where id = main_id or parent_category_id = main_id;
  end loop;

  -- Every remaining listing on a sub-category moves up to its main category
  -- (repeated, as a few old rows sit three levels deep).
  loop
    update public.services s
       set category_id = c.parent_category_id
      from public.service_categories c
     where s.category_id = c.id and c.parent_category_id is not null;
    exit when not found;
  end loop;

  -- Qualification checks for the new categories (brief §5): lashes & brows
  -- like other beauty work, and drivers for transport.
  update public.platform_settings
     set value = to_jsonb((value #>> '{}') || ', lash, brow, transport, driver'), updated_at = now()
   where key = 'skilled_category_keywords'
     and value #>> '{}' not ilike '%lash%';
end $$;
