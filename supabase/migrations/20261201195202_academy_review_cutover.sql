begin;

-- Preserve the earlier records in the manager archive.
revoke select on public.trainings from authenticated;
grant select (id,seller_id,direction,car_model,difficulty,customer_type,reply_limit,game_format,prompt,dialogue,
  outcome,created_at,academy_task_id,academy_request_id,academy_shared_url,knowledge_material_id) on public.trainings to authenticated;
revoke insert (seller_id,direction,car_model,difficulty,customer_type,reply_limit,game_format,prompt,dialogue,
  outcome,academy_task_id,academy_request_id,academy_report,academy_shared_url,knowledge_material_id)
  on public.trainings from authenticated;
revoke insert (training_id,rubric_id,criterion_marks,penalty_marks,strengths,mistakes,recommendations,manager_actions),
  update (rubric_id,criterion_marks,penalty_marks,strengths,mistakes,recommendations,manager_actions)
  on public.academy_evaluations from authenticated;
create policy academy_legacy_evaluations_archive on public.academy_evaluations as restrictive for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_legacy_chatgpt_archive on public.academy_chatgpt_evaluations as restrictive for select to authenticated
  using ((select academy_private.has_role('admin')));
create policy academy_legacy_confirmed_archive on public.reviews as restrictive for select to authenticated
  using ((select academy_private.has_role('admin')));

notify pgrst,'reload schema';
commit;
