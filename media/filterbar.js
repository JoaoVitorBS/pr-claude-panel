(function () {
  const F = window.ListFilters;

  function create({ h, icon, avatar, label, state, persist, renderList, call, toast, openPopover, closePopover, allItems }) {
    const counterEl = h('span', { class: 'counter' });
    const filtersBtn = h('button', { class: 'btn sm', title: 'Filtrar por autor, label, tamanho, idade, CI e situação da review', onClick: (event) => openFilters(event.currentTarget) }, icon('filter'), 'Filtros', counterEl);
    const savedBtn = h('button', { class: 'btn sm', title: 'Filtros salvos', onClick: (event) => openSaved(event.currentTarget) });
    const sortSelect = h(
      'select',
      {
        title: 'Ordenar',
        onChange: (event) => {
          state.sort = F.normalizeSort(event.target.value);
          persist();
          renderList();
        },
      },
      Object.values(F.Sort).map((value) => h('option', { value, title: F.SORT_HELP[value] }, F.SORT_LABEL[value])),
    );

    function apply(filters) {
      state.filters = F.normalize(filters);
      persist();
      renderList();
    }

    function saved() {
      return F.normalizeSaved(state.settings?.savedFilters);
    }

    function activeSaved() {
      return saved().find((one) => one.sort === state.sort && F.sameFilters(one.filters, state.filters));
    }

    function syncHeader() {
      const count = F.activeCount(state.filters);
      counterEl.textContent = count ? String(count) : '';
      counterEl.hidden = !count;
      filtersBtn.classList.toggle('on', count > 0);
      sortSelect.value = F.normalizeSort(state.sort);
      const current = activeSaved();
      savedBtn.replaceChildren(current ? current.name : 'Filtros salvos', icon('chevron-down'));
    }

    function toggleRow({ on, text, sub, lead, onClick }) {
      return h(
        'div',
        { class: 'popover-item', role: 'menuitemcheckbox', 'aria-checked': on ? 'true' : 'false', onClick },
        h('span', { class: 'check-slot' }, on && icon('check')),
        lead,
        h('span', { class: 'info' }, h('strong', {}, text), sub && h('small', {}, sub)),
      );
    }

    function chipGroup(values, labels, helps, selected, onPick) {
      return h(
        'span',
        { class: 'segmented' },
        values.map((value) => h('button', { class: selected.includes(value) ? 'on' : '', title: helps?.[value], onClick: () => onPick(value) }, labels[value])),
      );
    }

    function openFilters(anchor) {
      const body = h('div', { class: 'filter-panel' });
      const draw = () => {
        const filters = state.filters;
        const { authors, labels } = F.facets(allItems());
        const age = h('input', {
          type: 'number',
          min: '1',
          placeholder: 'dias',
          value: filters.olderThan ? String(filters.olderThan) : '',
          onChange: (event) => {
            apply({ ...state.filters, olderThan: event.target.value });
            draw();
          },
        });
        body.replaceChildren(
          h('div', { class: 'filter-group' }, h('div', { class: 'filter-title' }, 'Situação'),
            Object.values(F.Flag).map((flag) =>
              toggleRow({
                on: filters[flag],
                text: F.FLAG_LABEL[flag],
                sub: flag === F.Flag.BlockingMe && !state.viewer ? 'Lendo o seu login no GitHub…' : F.FLAG_HELP[flag],
                onClick: () => {
                  apply({ ...state.filters, [flag]: !state.filters[flag] });
                  draw();
                },
              }),
            ),
          ),
          h('div', { class: 'filter-group inline' }, h('div', { class: 'filter-title' }, 'CI'),
            chipGroup(Object.values(F.Ci), { red: 'Vermelho', yellow: 'Amarelo', green: 'Verde', none: 'Sem CI' }, undefined, filters.ci, (value) => {
              apply(F.toggle(state.filters, 'ci', value));
              draw();
            }),
          ),
          h('div', { class: 'filter-group inline' }, h('div', { class: 'filter-title' }, 'Tamanho'),
            chipGroup(Object.values(F.Size), F.SIZE_LABEL, F.SIZE_HELP, filters.sizes, (value) => {
              apply(F.toggle(state.filters, 'sizes', value));
              draw();
            }),
            h('small', { class: 'muted' }, 'linhas alteradas'),
          ),
          h('div', { class: 'filter-group inline' }, h('div', { class: 'filter-title' }, 'Idade'), h('span', { class: 'muted' }, 'aberta há mais de'), age, h('span', { class: 'muted' }, 'dias')),
          h('div', { class: 'filter-group' }, h('div', { class: 'filter-title' }, 'Autor'),
            h('div', { class: 'filter-scroll' },
              authors.length === 0 && h('div', { class: 'empty-row' }, 'Nenhuma PR carregada.'),
              authors.map((one) =>
                toggleRow({
                  on: filters.authors.includes(one.login),
                  text: one.login,
                  lead: avatar(one.avatar, 20, one.login),
                  onClick: () => {
                    apply(F.toggle(state.filters, 'authors', one.login));
                    draw();
                  },
                }),
              ),
            ),
          ),
          h('div', { class: 'filter-group' }, h('div', { class: 'filter-title' }, 'Label'),
            h('div', { class: 'filter-scroll' },
              labels.length === 0 && h('div', { class: 'empty-row' }, 'Nenhuma label nas PRs carregadas.'),
              labels.map((one) =>
                toggleRow({
                  on: filters.labels.includes(one.name),
                  text: one.name,
                  lead: h('span', { class: 'swatch', style: { background: `#${one.color}` } }),
                  onClick: () => {
                    apply(F.toggle(state.filters, 'labels', one.name));
                    draw();
                  },
                }),
              ),
            ),
          ),
        );
      };
      draw();
      openPopover(
        anchor,
        h(
          'div',
          { class: 'popover filters' },
          h('div', { class: 'popover-head' }, 'Filtros', h('button', { class: 'btn xs invisible', onClick: () => (apply(F.empty()), draw()) }, 'Limpar')),
          body,
          h('div', { class: 'popover-foot muted' }, 'Combinam entre si: dentro de um grupo vale qualquer um, entre grupos valem todos.'),
        ),
      );
    }

    async function storeSaved(list, done) {
      state.settings = { ...state.settings, savedFilters: list };
      syncHeader();
      try {
        await call('saveSettings', { settings: { savedFilters: list } });
        if (done) toast(done);
      } catch (error) {
        toast(`Não consegui salvar os filtros: ${error.message}`, 'bad');
      }
    }

    function openSaved(anchor) {
      const list = saved();
      const current = activeSaved();
      const name = h('input', { type: 'text', placeholder: 'Nome do filtro', value: current?.name ?? '' });
      const save = async () => {
        try {
          const next = F.saveAs(list, { name: name.value, filters: state.filters, sort: state.sort });
          closePopover();
          await storeSaved(next, `Filtro “${name.value.trim()}” salvo.`);
        } catch (error) {
          name.focus();
          toast(error.message, 'bad');
        }
      };
      name.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') save();
      });
      openPopover(
        anchor,
        h(
          'div',
          { class: 'popover' },
          h('div', { class: 'popover-head' }, 'Filtros salvos'),
          h(
            'div',
            { class: 'popover-list' },
            list.length === 0 && h('div', { class: 'empty-row' }, 'Nenhum filtro salvo ainda.'),
            list.map((one) =>
              h(
                'div',
                {
                  class: 'popover-item',
                  onClick: () => {
                    state.filters = F.normalize(one.filters);
                    state.sort = one.sort;
                    persist();
                    closePopover();
                    renderList();
                  },
                },
                h('span', { class: 'check-slot' }, current?.name === one.name && icon('check')),
                h('span', { class: 'info' }, h('strong', {}, one.name), h('small', {}, [...F.describe(one.filters).map((chip) => chip.text), F.SORT_LABEL[one.sort]].join(' · ') || 'Sem filtro')),
                h('button', {
                  class: 'btn xs invisible icon-only',
                  title: `Apagar “${one.name}”`,
                  onClick: (event) => {
                    event.stopPropagation();
                    closePopover();
                    storeSaved(list.filter((other) => other.name !== one.name), `Filtro “${one.name}” apagado.`);
                  },
                }, icon('trash')),
              ),
            ),
          ),
          h('div', { class: 'popover-filter saved-new' }, name, h('button', { class: 'btn sm primary', onClick: save }, 'Salvar os atuais')),
        ),
      );
    }

    function activeBar() {
      syncHeader();
      const chips = F.describe(state.filters);
      if (!chips.length) return undefined;
      return h(
        'div',
        { class: 'filter-chips' },
        icon('filter', 'fg-muted'),
        chips.map((chip) => {
          const labelItem = chip.key === 'labels' ? allItems().flatMap((pr) => pr.labels).find((one) => one.name === chip.value) : undefined;
          if (labelItem) return label(labelItem, () => apply(F.without(state.filters, chip.key, chip.value)));
          return h('span', { class: 'filter-chip' }, chip.text, h('button', { class: 'label-x', title: 'Remover', onClick: () => apply(F.without(state.filters, chip.key, chip.value)) }, icon('x')));
        }),
        h('button', { class: 'btn xs invisible', onClick: () => apply(F.empty()) }, 'Limpar filtros'),
      );
    }

    function loadViewer() {
      call('viewer')
        .then((message) => {
          state.viewer = message.login;
          renderList();
        })
        .catch(() => undefined);
    }

    syncHeader();
    loadViewer();

    return {
      header: () => [filtersBtn, sortSelect, savedBtn],
      matches: (pr) => F.matches(pr, state.filters, { viewer: state.viewer }),
      sort: (items) => F.sortItems(items, state.sort),
      activeBar,
      syncHeader,
    };
  }

  window.FilterBar = { create };
})();
