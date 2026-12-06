import { useState } from 'react';
import { api, type JunctionSummary } from '../api';

type Run = (key: string, fn: () => Promise<unknown>, success?: string) => Promise<void>;

export function JunctionBar(props: {
  junctions: JunctionSummary[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreated: (id: string) => void;
  run: Run;
}) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [name, setName] = useState('');

  const create = () =>
    props.run(
      'create',
      async () => {
        const snap = await api.createJunction({ id: id.trim(), name: name.trim() || id.trim() });
        setOpen(false);
        setId('');
        setName('');
        props.onCreated(snap.config.id);
      },
      'Junction created',
    );

  return (
    <div className="jbar">
      <select value={props.selected ?? ''} onChange={(e) => props.onSelect(e.target.value)} aria-label="Junction">
        {props.junctions.map((j) => (
          <option key={j.id} value={j.id}>
            {j.name} ({j.mode})
          </option>
        ))}
      </select>
      <button onClick={() => setOpen((o) => !o)}>{open ? 'Cancel' : '+ Junction'}</button>
      {open && (
        <form
          className="jform"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <input placeholder="id e.g. junction-b" value={id} onChange={(e) => setId(e.target.value)} required pattern="[a-zA-Z0-9_-]+" />
          <input placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
          <button type="submit" disabled={!id.trim()}>
            Create
          </button>
        </form>
      )}
    </div>
  );
}
