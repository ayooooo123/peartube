use gpui_kit::*;

use super::{CatalogShelvesRequest, PearTube, ShelfData, ShelfSurface, run_blocking};
use crate::catalog_shelves::CatalogShelvesResponse;

impl PearTube {
    fn set_surface_flags(&mut self, surface: ShelfSurface, loaded: bool, loading: bool) {
        let cat = &mut self.external_catalog;
        if let Some(meta) = cat.surface_meta_mut(surface) {
            meta.loaded = loaded;
            meta.loading = loading;
            if surface == ShelfSurface::Home {
                cat.home_loaded |= loaded;
                cat.home_loading = loading && !cat.home_loaded;
            }
        }
    }

    fn sync_home_hero_cache_from_shelves(&mut self, cx: &mut Context<Self>) {
        let trending = |id: &str| {
            self.external_catalog.home_shelves.iter()
                .find(|s| s.spec.id == id)
                .map(|s| s.raw_items.clone())
                .unwrap_or_default()
        };
        let movies = trending("home_trending_movies");
        let series = trending("home_trending_series");
        if movies.is_empty() && series.is_empty() {
            return;
        }
        let mut heroes = movies.iter().take(4).chain(series.iter().take(2)).take(5);
        let index = self.home_hero_index % heroes.clone().count();
        let hero = heroes.nth(index).map(|item| {
            let backdrop = (!item.backdrop.trim().is_empty()).then(|| item.backdrop.clone());
            (item.imdb_id.clone(), backdrop)
        });
        self.external_catalog.home_movies = movies;
        self.external_catalog.home_series = series;
        self.external_catalog.home_loaded = true;
        self.external_catalog.home_loading = false;
        if let Some((imdb, bg)) = hero {
            self.prefetch_hero_art(imdb, bg, cx);
        }
    }

    fn apply_engine_wave_results(
        &mut self,
        surface: ShelfSurface,
        reply: CatalogShelvesResponse,
        first_page: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        let any_ok = reply.shelves.iter().any(|s| !s.items.is_empty());
        let mut wave_ids = Vec::with_capacity(reply.shelves.len());
        for shelf in reply.shelves.into_iter().map(ShelfData::from_engine_shelf) {
            self.external_catalog.ensure_scroll_handles(surface, std::slice::from_ref(&shelf.spec));
            wave_ids.push(shelf.spec.id.clone());
            let shelves = self.external_catalog.shelves_mut(surface);
            if let Some(existing) = shelves.iter_mut().find(|s| s.spec.id == shelf.spec.id) {
                *existing = shelf;
            } else {
                shelves.push(shelf);
            }
        }
        let next_idx = if reply.has_more_shelves {
            self.external_catalog.shelves(surface).len()
        } else {
            reply.total_shelves
        };
        if let Some(meta) = self.external_catalog.surface_meta_mut(surface) {
            meta.total = Some(reply.total_shelves);
            meta.next_idx = next_idx;
        }
        if surface == ShelfSurface::Home && first_page {
            self.sync_home_hero_cache_from_shelves(cx);
        }
        self.recompute_all_surface_dedups();
        let posters: Vec<_> = self.external_catalog.shelves(surface).iter()
            .filter(|s| wave_ids.contains(&s.spec.id))
            .flat_map(|s| s.visible_items.iter().take(16))
            .map(|it| (it.imdb_id.clone(), it.poster.clone()))
            .collect();
        self.prefetch_catalog_item_posters(&posters, cx);
        cx.notify();
        any_ok
    }

    pub fn ensure_surface_shelves(&mut self, surface: ShelfSurface, cx: &mut Context<Self>) {
        let Some(meta) = self.external_catalog.surface_meta(surface) else { return };
        if self.is_p2p_only_metadata() || meta.loaded || meta.loading || self.api_client().is_none() {
            return;
        }
        self.external_catalog.shelves_mut(surface).clear();
        if let Some(meta) = self.external_catalog.surface_meta_mut(surface) {
            meta.next_idx = 0;
            meta.total = None;
        }
        self.load_next_shelf_wave(surface, cx);
    }

    pub fn load_next_shelf_wave(&mut self, surface: ShelfSurface, cx: &mut Context<Self>) {
        let Some(meta) = self.external_catalog.surface_meta(surface) else { return };
        let start = meta.next_idx;
        if self.is_p2p_only_metadata() || meta.loading || meta.total.is_some_and(|total| start >= total) {
            return;
        }
        let Some(client) = self.api_client() else { return };
        let first_page = start == 0;
        let wave_size = if first_page {
            4
        } else {
            meta.total.map(|t| t.saturating_sub(start).clamp(1, 20)).unwrap_or(16)
        };
        let req = CatalogShelvesRequest {
            surface: Some(Self::surface_api_name(surface).into()),
            seed: Some(self.external_catalog.shelf_session_seed.to_string()),
            offset: Some(start),
            limit: Some(wave_size),
            exclude: self.collect_surface_exclude_list(surface),
            ..Default::default()
        };
        self.set_surface_flags(surface, !first_page, true);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let wave_res = run_blocking(move || client.catalog_shelves(&req)).await;
            let _ = this.update(cx, |this, cx| {
                let any_ok = match wave_res {
                    Ok(Ok(reply)) => this.apply_engine_wave_results(surface, reply, first_page, cx),
                    _ => false,
                };
                this.set_surface_flags(surface, !first_page || any_ok, false);
                cx.notify();
                if let Some(meta) = this.external_catalog.surface_meta(surface)
                    && meta.total.is_some_and(|total| meta.next_idx < total)
                {
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(std::time::Duration::from_millis(250)).await;
                        let _ = this.update(cx, |this, cx| this.load_next_shelf_wave(surface, cx));
                    })
                    .detach();
                }
            });
        })
        .detach();
    }
}
