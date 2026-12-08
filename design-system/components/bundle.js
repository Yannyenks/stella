/* @ds-bundle: {"format":4,"namespace":"Stella","components":[{"name":"CommandBar"},{"name":"MissionStep"},{"name":"StatusBadge"},{"name":"ApprovalPrompt"},{"name":"AgentChip"},{"name":"Button"},{"name":"Metric"}]} */
(function () {
  var React = window.React;
  var h = React.createElement;
  var cx = function () {
    return Array.prototype.filter.call(arguments, Boolean).join(' ');
  };

  var STATUS_LABELS = {
    planifiee: 'Planifiée',
    en_cours: 'En cours',
    bloquee: 'Bloquée',
    reussie: 'Réussie',
    echouee: 'Échouée',
    annulee: 'Annulée',
  };

  function Button(props) {
    var variant = props.variant || 'secondary';
    var rest = Object.assign({}, props);
    delete rest.variant;
    delete rest.size;
    delete rest.className;
    return h('button', Object.assign({ type: 'button' }, rest, {
      className: cx('st-btn', 'st-btn-' + variant, props.size === 'sm' && 'st-btn-sm', props.className),
    }), props.children);
  }

  function StatusBadge(props) {
    var status = props.status || 'planifiee';
    return h('span', { className: 'st-badge st-badge-' + status }, props.children || STATUS_LABELS[status] || status);
  }

  function AgentChip(props) {
    var initial = (props.name || '?').trim().charAt(0).toUpperCase();
    return h('span', { className: cx('st-chip', props.active && 'st-chip-active') },
      h('span', { className: 'st-chip-mark', 'aria-hidden': 'true' }, initial),
      h('span', null, props.name),
      props.model ? h('span', { className: 'st-chip-model' }, props.model) : null);
  }

  var SendIcon = h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M8 13V3M8 3L3.5 7.5M8 3l4.5 4.5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }));

  function CommandBar(props) {
    var state = React.useState(props.defaultValue || '');
    var value = state[0];
    var setValue = state[1];
    var submit = function (event) {
      event.preventDefault();
      if (value.trim() && props.onSubmit) props.onSubmit(value.trim());
    };
    return h('form', { className: 'st-cmd', onSubmit: submit },
      h('textarea', {
        id: props.id || 'st-cmd-input',
        'aria-label': props.label || 'Demande à STELLA',
        placeholder: props.placeholder || 'Décrivez le résultat attendu, STELLA s’occupe du reste…',
        value: value,
        onChange: function (e) { setValue(e.target.value); },
        onKeyDown: function (e) { if (e.key === 'Enter' && !e.shiftKey) submit(e); },
      }),
      h('div', { className: 'st-cmd-foot' },
        h('div', { className: 'st-row' }, props.agent || null,
          props.hint ? h('span', { className: 'st-cmd-hint' }, props.hint) : null),
        h('button', { type: 'submit', className: 'st-cmd-send', 'aria-label': 'Envoyer', disabled: !value.trim() }, SendIcon)));
  }

  function MissionStep(props) {
    var status = props.status || 'planifiee';
    var meta = [props.agent, props.attempts > 1 ? 'tentative ' + props.attempts : null].filter(Boolean).join(' · ');
    return h('div', { className: 'st-step st-step-' + status },
      h('span', { className: 'st-step-n' }, props.position),
      h('div', { style: { minWidth: 0 } },
        h('p', { className: 'st-step-title' }, props.title),
        meta ? h('div', { className: 'st-step-meta' }, meta) : null,
        props.proof ? h('div', { className: 'st-step-proof' }, h('b', null, 'Preuve vérifiée · '), props.proof) : null),
      h(StatusBadge, { status: status }));
  }

  function ApprovalPrompt(props) {
    var risk = props.risk || 'standard';
    return h('section', { className: 'st-approval', 'aria-label': 'Action à approuver' },
      h('div', { className: 'st-approval-head' },
        h('div', null,
          h('p', { className: 'st-approval-title' }, props.title),
          h('div', { className: 'st-approval-tool' }, props.tool)),
        h(StatusBadge, { status: 'bloquee' }, 'En attente de vous')),
      props.args ? h('pre', { className: 'st-approval-args' }, props.args) : null,
      props.consequence ? h('p', { className: cx('st-approval-risk', risk === 'high' && 'st-approval-risk-high') }, props.consequence) : null,
      h('div', { className: 'st-approval-actions' },
        h(Button, { variant: 'primary', onClick: props.onApprove }, 'Approuver'),
        props.allowAlways === false ? null : h(Button, { variant: 'secondary', onClick: props.onAlways }, 'Toujours dans cette conversation'),
        h(Button, { variant: 'quiet', onClick: props.onReject }, 'Refuser')));
  }

  function Metric(props) {
    var pct = typeof props.ratio === 'number' ? Math.max(0, Math.min(1, props.ratio)) : null;
    var low = pct !== null && pct < (props.lowAt || 0.15);
    return h('div', { className: cx('st-metric', low && 'st-metric-low') },
      h('span', { className: 'st-metric-label' }, props.label),
      h('span', null, h('span', { className: 'st-metric-value' }, props.value),
        props.unit ? h('span', { className: 'st-metric-unit' }, props.unit) : null),
      pct !== null ? h('div', { className: 'st-metric-track', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct * 100), 'aria-label': props.label },
        h('div', { className: 'st-metric-fill', style: { width: (pct * 100) + '%' } })) : null,
      props.note ? h('span', { className: 'st-metric-note' }, props.note) : null);
  }

  window.Stella = Object.assign(window.Stella || {}, {
    CommandBar: CommandBar,
    MissionStep: MissionStep,
    StatusBadge: StatusBadge,
    ApprovalPrompt: ApprovalPrompt,
    AgentChip: AgentChip,
    Button: Button,
    Metric: Metric,
  });
})();
