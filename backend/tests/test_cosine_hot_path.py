"""Tests de parité du cosinus sémantique « hot path » (O(n²)).

Verrouille la correction de performance du cosinus (scan de doublons,
recherche sémantique) :
  (a) ``cosine_similarity_normed(v1, norm(v1), v2, norm(v2))`` donne
      EXACTEMENT (au bit près) le résultat de ``cosine_similarity(v1, v2)`` ;
  (b) ``GET /api/keywords/scan-duplicates`` renvoie les MÊMES groupes que
      l'algorithme de référence (l'ancienne boucle O(n²) avec json.loads et
      normes recalculés à chaque paire) sur un jeu de données mêlant groupes
      de 2 et 3, vecteur isolé, vecteur nul et embedding illisible ;
  (c) le parsing des embeddings et le calcul des normes sont SORTIS de la
      double boucle (garde statique + compteurs sur mocks) ;
  (d) la recherche sémantique ``GET /api/keywords?semantic=…`` renvoie les
      mêmes résultats (mêmes ids, mêmes similarités) que la référence.

Aucun réseau : ``embeddings.generate_embedding`` est monkeypatché.
"""

import inspect
import json
import math
import random
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from db import get_db
from routes.helpers import _privacy_filter

USER_ID = "test-user-123"


# ── Fixtures ───────────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _ensure_user_and_clean(app):
    """Utilisateur de test (contraintes FK) + tables keywords vides.

    Nettoie AVANT et APRÈS chaque test : les autres suites (test_filters,
    test_embeddings…) lisent la même base et ne doivent pas hériter de nos
    keywords (dont un embedding volontairement illisible).
    """
    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO users (id, username, display_name, role) "
        "VALUES (?, ?, ?, ?)",
        (USER_ID, "testuser", "Test User", "user"),
    )
    conn.execute("DELETE FROM keywords")
    conn.execute("DELETE FROM keyword_embeddings")
    conn.commit()
    conn.close()
    yield
    conn = get_db()
    conn.execute("DELETE FROM keywords")
    conn.execute("DELETE FROM keyword_embeddings")
    conn.commit()
    conn.close()


def _headers(make_token):
    return {"Authorization": f"Bearer {make_token(USER_ID, role='user')}"}


def _insert_keyword(conn, keyword, description="desc", embedding=None,
                    privacy_status="public"):
    """Insère un keyword (+ son embedding JSON si fourni) et retourne son id."""
    cur = conn.cursor()
    cur.execute(
        "INSERT INTO keywords (keyword, description, section_id, section_title, "
        "subsection_id, subsection_title, nsfw, privacy_status, user_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (keyword, description, "1", "Section", "1.1", "Sub", 0,
         privacy_status, USER_ID),
    )
    kid = cur.lastrowid
    if embedding is not None:
        cur.execute(
            "INSERT INTO keyword_embeddings (keyword_id, embedding) VALUES (?, ?)",
            (kid, embedding if isinstance(embedding, str) else json.dumps(embedding)),
        )
    conn.commit()
    return kid


def _scan_rows():
    """Les lignes telles que la requête du scan les renvoie."""
    privacy_where, privacy_params = _privacy_filter(USER_ID)
    conn = get_db()
    cur = conn.cursor()
    cur.execute(f"""
        SELECT k.id, k.keyword, k.description, k.privacy_status, ke.embedding
        FROM keywords k
        JOIN keyword_embeddings ke ON ke.keyword_id = k.id
        WHERE {privacy_where}
    """, privacy_params)
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows


# ── Référence : l'ANCIENNE boucle O(n²) (parité) ──────────────────────
# Copie littérale de l'algorithme d'avant la correction (le parsing et les
# normes étaient refaits à chaque paire). Sert d'oracle pour (b).

def _reference_scan_groups(rows, threshold=0.85):
    from embeddings import cosine_similarity

    semantic_groups = []
    visited = set()
    for i, r1 in enumerate(rows):
        if r1['id'] in visited:
            continue
        try:
            v1 = json.loads(r1['embedding'])
        except Exception:
            continue
        group = [{
            'id': r1['id'],
            'keyword': r1['keyword'],
            'description': r1['description'],
            'privacy_status': r1['privacy_status'],
            'similarity': 1.0,
        }]
        visited.add(r1['id'])
        for j, r2 in enumerate(rows):
            if j <= i or r2['id'] in visited:
                continue
            try:
                v2 = json.loads(r2['embedding'])
                sim = cosine_similarity(v1, v2)
                if sim >= threshold:
                    group.append({
                        'id': r2['id'],
                        'keyword': r2['keyword'],
                        'description': r2['description'],
                        'privacy_status': r2['privacy_status'],
                        'similarity': round(sim, 4),
                    })
                    visited.add(r2['id'])
            except Exception:
                continue
        if len(group) > 1:
            group.sort(key=lambda x: x['similarity'], reverse=True)
            semantic_groups.append(group)
    semantic_groups.sort(key=lambda g: len(g), reverse=True)
    return semantic_groups


def _reference_semantic_search(rows, query_vec, min_confidence, q_lower='',
                               neg_lower=''):
    """Ancienne boucle de la recherche sémantique (référence)."""
    from embeddings import cosine_similarity

    scored = []
    for r in rows:
        try:
            emb = json.loads(r['embedding'])
        except Exception:
            continue
        sim = cosine_similarity(query_vec, emb)
        if sim < min_confidence:
            continue
        if q_lower or neg_lower:
            fields = [
                (r['keyword'] or '').lower(),
                (r['description'] or '').lower(),
                (r['section_title'] or '').lower(),
                (r['subsection_title'] or '').lower(),
            ]
            if q_lower and not any(q_lower in f for f in fields):
                continue
            if neg_lower and any(neg_lower in f for f in fields):
                continue
        d = dict(r)
        d.pop('embedding', None)
        d['similarity'] = round(sim, 4)
        scored.append(d)
    scored.sort(key=lambda x: x.get('similarity', 0), reverse=True)
    return scored


def _semantic_rows():
    privacy_where, privacy_params = _privacy_filter(USER_ID)
    conn = get_db()
    cur = conn.cursor()
    cur.execute(f"""
        SELECT k.id, k.keyword, k.description, k.section_id, k.section_title,
               k.subsection_id, k.subsection_title, k.nsfw, k.privacy_status,
               k.user_id, ke.embedding
        FROM keywords k
        JOIN keyword_embeddings ke ON ke.keyword_id = k.id
        WHERE {privacy_where}
    """, privacy_params)
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return rows


# ── Jeu de données commun (b) et (d) ───────────────────────────────────

def _seed_dataset(conn):
    """Jeu de test : groupes sémantiques + cas limites.

    Retourne un dict des ids insérés.
    """
    # base vectorielle dim 8
    def vec(*vals):
        return list(vals)

    ids = {}
    # groupe A (2 membres) : cos(1,0,…) vs (0.98, 0.17, 0…) ~0.985
    ids['a1'] = _insert_keyword(conn, "chat", "félin domestique", vec(1.0, 0.0, 0.0, 0.0, 0.1, 0.0, 0.0, 0.0))
    ids['a2'] = _insert_keyword(conn, "chaton", "jeune chat", vec(0.98, 0.17, 0.0, 0.0, 0.1, 0.0, 0.0, 0.0))
    # groupe B (3 membres) : quasi colinéaires
    ids['b1'] = _insert_keyword(conn, "voiture", "véhicule à roues", vec(0.0, 1.0, 0.0, 0.0, 0.0, 0.2, 0.0, 0.0))
    ids['b2'] = _insert_keyword(conn, "auto", "voiture", vec(0.0, 0.99, 0.01, 0.0, 0.0, 0.2, 0.0, 0.0))
    ids['b3'] = _insert_keyword(conn, "automobile", "voiture automobile", vec(0.0, 1.0, 0.02, 0.0, 0.0, 0.19, 0.0, 0.0))
    # isolé (orthogonal aux deux groupes)
    ids['iso'] = _insert_keyword(conn, "planète", "corps céleste", vec(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0))
    # vecteur nul : jamais apparié (garde norme 0)
    ids['zero'] = _insert_keyword(conn, "nul", "vecteur nul", vec(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0))
    # embedding illisible : ignoré proprement
    ids['bad'] = _insert_keyword(conn, "corrompu", "embedding illisible", "{ceci n'est pas du json")
    return ids


# ── (a) Parité au bit près ─────────────────────────────────────────────


class TestCosineParity:
    """cosine_similarity_normed == cosine_similarity au bit près."""

    CASES = [
        ([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]),          # identiques
        ([1.0, 0.0], [0.0, 1.0]),                     # orthogonaux
        ([1.0, 0.0], [-1.0, 0.0]),                    # opposés
        ([1.0, 0.0], [-1.0, 1.0]),                    # négatif partiel
        ([3.0, 4.0], [-4.0, 3.0]),                    # norme non triviale
        ([1.0, 2.0, 3.0], [-1.0, -2.0, -3.0]),        # colinéaires négatifs
        ([0.5, 0.5, 0.5, 0.5], [0.5, -0.5, 0.5, -0.5]),
        ([1e-9, 2e-9], [2e-9, 1e-9]),                 # très petits
        ([1e10, 2e10], [2e10, 1e10]),                 # très grands
        ([1.0, 2.0, 3.0], [1.0, 2.0]),                # longueurs différentes
        ([1.0], [1.0]),
    ]

    @pytest.mark.parametrize("vec_a,vec_b", CASES)
    def test_parite_exacte(self, vec_a, vec_b):
        from embeddings import (
            cosine_similarity,
            cosine_similarity_normed,
            vector_norm,
        )

        expected = cosine_similarity(vec_a, vec_b)
        got = cosine_similarity_normed(
            vec_a, vector_norm(vec_a), vec_b, vector_norm(vec_b))
        assert got == expected
        # même flottant, y compris le signe (0.0 et -0.0 confondus par ==)
        assert math.copysign(1.0, got) == math.copysign(1.0, expected)

    def test_vecteurs_nuls_et_vides(self):
        from embeddings import (
            cosine_similarity,
            cosine_similarity_normed,
            vector_norm,
        )

        for a, b in [([0.0, 0.0], [1.0, 0.0]),
                     ([1.0, 0.0], [0.0, 0.0]),
                     ([0.0, 0.0], [0.0, 0.0]),
                     ([], []),
                     ([], [1.0])]:
            assert cosine_similarity_normed(
                a, vector_norm(a), b, vector_norm(b)) == 0.0
            assert cosine_similarity(a, b) == 0.0
        # norme nulle pour un vecteur nul / vide
        assert vector_norm([0.0, 0.0]) == 0.0
        assert vector_norm([]) == 0.0

    def test_vecteurs_unite(self):
        from embeddings import (
            cosine_similarity,
            cosine_similarity_normed,
            vector_norm,
        )

        for axis in range(4):
            a = [0.0] * 4
            a[axis] = 1.0
            for axis2 in range(4):
                b = [0.0] * 4
                b[axis2] = 1.0
                assert cosine_similarity_normed(
                    a, vector_norm(a), b, vector_norm(b)
                ) == cosine_similarity(a, b)

    def test_parite_aleatoire_768d(self):
        """300 paires pseudo-aléatoires de dimension 768 : zéro écart."""
        from embeddings import (
            cosine_similarity,
            cosine_similarity_normed,
            vector_norm,
        )

        rng = random.Random(1234)
        for _ in range(300):
            dim = rng.choice([8, 64, 768])
            a = [rng.uniform(-1.0, 1.0) for _ in range(dim)]
            b = [rng.uniform(-1.0, 1.0) for _ in range(dim)]
            assert cosine_similarity_normed(
                a, vector_norm(a), b, vector_norm(b)
            ) == cosine_similarity(a, b)
        # paires quasi colinéaires (cas réel d'un scan de doublons)
        for _ in range(50):
            base = [rng.gauss(0, 1) for _ in range(768)]
            other = [x + rng.gauss(0, 0.05) for x in base]
            assert cosine_similarity_normed(
                base, vector_norm(base), other, vector_norm(other)
            ) == cosine_similarity(base, other)

    def test_vector_norm_est_la_norme_de_cosine_similarity(self):
        """La norme de vector_norm est celle de cosine_similarity (** 0.5).

        ``math.sqrt`` diffère de ``** 0.5`` sur le dernier bit pour certains
        flottants : on verrouille donc l'expression exacte.
        """
        from embeddings import vector_norm

        for vec in ([1.0, 2.0, 3.0], [0.5] * 7, [3.0, 4.0]):
            assert vector_norm(vec) == sum(a * a for a in vec) ** 0.5

    def test_cosine_similarity_inchangee(self):
        """La fonction publique historique garde sa formule et son résultat."""
        from embeddings import cosine_similarity

        assert cosine_similarity([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]) == pytest.approx(1.0)
        assert cosine_similarity([1.0, 0.0], [0.0, 1.0]) == 0.0
        assert cosine_similarity([1.0, 0.0], [-1.0, 0.0]) == pytest.approx(-1.0)


# ── (b) Le scan renvoie exactement les mêmes groupes ───────────────────


class TestScanParity:

    def test_scan_identique_a_la_reference(self, client, make_token):
        conn = get_db()
        ids = _seed_dataset(conn)
        conn.close()

        rows = _scan_rows()
        assert len(rows) == 8  # 7 embeddings lisibles + 1 illisible
        expected = _reference_scan_groups(rows)

        resp = client.get("/api/keywords/scan-duplicates",
                          headers=_headers(make_token))
        assert resp.status_code == 200
        data = resp.get_json()

        assert data['semantic_groups'] == expected
        assert data['semantic_count'] == len(expected)
        # le jeu de test doit produire de VRAIS groupes (test non vacuous)
        sizes = sorted(len(g) for g in data['semantic_groups'])
        assert sizes == [2, 3], f"groupes attendus [2, 3], obtenu {sizes}"
        # ni le vecteur nul ni l'embedding illisible n'apparaissent
        flat_ids = {m['id'] for g in data['semantic_groups'] for m in g}
        assert ids['zero'] not in flat_ids
        assert ids['bad'] not in flat_ids
        assert ids['iso'] not in flat_ids
        # chaque membre d'un groupe porte sa similarité (le 1er = 1.0)
        for g in data['semantic_groups']:
            assert g[0]['similarity'] == 1.0
            assert all(0.85 <= m['similarity'] <= 1.0 for m in g)

    def test_seuil_085_verrouille(self, client, make_token):
        """Un couple à similarité ~0.84 ne doit PAS être groupé (seuil 0.85)."""
        conn = get_db()
        a = [1.0, 0.0, 0.0, 0.0]
        # cos = 0.84 exactement ? on vise 0.84 (< 0.85)
        b = [0.84, math.sqrt(1 - 0.84 ** 2), 0.0, 0.0]
        _insert_keyword(conn, "seuil-a", "d", a)
        _insert_keyword(conn, "seuil-b", "d", b)
        conn.close()

        resp = client.get("/api/keywords/scan-duplicates",
                          headers=_headers(make_token))
        assert resp.status_code == 200
        data = resp.get_json()
        assert data['semantic_groups'] == []

        # et un couple juste au-dessus (0.86) DOIT être groupé
        conn = get_db()
        conn.execute("DELETE FROM keywords")
        conn.execute("DELETE FROM keyword_embeddings")
        conn.commit()
        c = [0.86, math.sqrt(1 - 0.86 ** 2), 0.0, 0.0]
        _insert_keyword(conn, "seuil-c", "d", a)
        _insert_keyword(conn, "seuil-d", "d", c)
        conn.close()

        resp = client.get("/api/keywords/scan-duplicates",
                          headers=_headers(make_token))
        data = resp.get_json()
        assert len(data['semantic_groups']) == 1
        assert len(data['semantic_groups'][0]) == 2


# ── (c) Pas de json.loads ni de norme dans la boucle ───────────────────


class TestHotLoopGuards:

    def test_garde_statique_scan(self):
        """Le code du scan ne contient qu'UN json.loads (hors boucle)."""
        from routes.keywords import scan_keyword_duplicates

        src = inspect.getsource(scan_keyword_duplicates)
        code = "\n".join(line.split("#", 1)[0] for line in src.splitlines())
        assert code.count("json.loads") == 1
        assert code.count("vector_norm(") == 1
        assert code.count("cosine_similarity_normed(") == 1
        # la fonction historique n'est plus appelée dans le scan
        assert "cosine_similarity(" not in code

    def test_garde_statique_recherche_semantique(self):
        from routes.keywords import list_or_create_keywords

        src = inspect.getsource(list_or_create_keywords)
        code = "\n".join(line.split("#", 1)[0] for line in src.splitlines())
        semantic = code.split("if semantic_text")[-1]
        assert semantic.count("cosine_similarity_normed(") == 1
        assert "cosine_similarity(" not in semantic

    def test_compteur_json_loads_scan(self, client, make_token):
        """json.loads est appelé UNE fois par embedding, pas une par paire."""
        conn = get_db()
        _seed_dataset(conn)
        conn.close()

        import routes.keywords as kw_routes

        calls = {"loads": 0, "dumps": 0}
        real_loads = json.loads
        real_dumps = json.dumps

        def counted_loads(*args, **kwargs):
            calls["loads"] += 1
            return real_loads(*args, **kwargs)

        def counted_dumps(*args, **kwargs):
            calls["dumps"] += 1
            return real_dumps(*args, **kwargs)

        proxy = SimpleNamespace(
            loads=counted_loads,
            dumps=counted_dumps,
        )
        with patch.object(kw_routes, "json", proxy):
            resp = client.get("/api/keywords/scan-duplicates",
                              headers=_headers(make_token))
        assert resp.status_code == 200
        data = resp.get_json()
        assert data['semantic_count'] == 2
        # 8 lignes (dont 1 illisible) → 8 parsing, très loin des 28 paires
        assert calls["loads"] == 8

    def test_compteur_vector_norm_scan(self, client, make_token):
        """vector_norm est appelé une fois par embedding lisible, pas par paire."""
        conn = get_db()
        _seed_dataset(conn)
        conn.close()

        import embeddings as emb_mod

        real_norm = emb_mod.vector_norm
        calls = {"n": 0}

        def counted_norm(vec):
            calls["n"] += 1
            return real_norm(vec)

        with patch.object(emb_mod, "vector_norm", counted_norm):
            resp = client.get("/api/keywords/scan-duplicates",
                              headers=_headers(make_token))
        assert resp.status_code == 200
        assert resp.get_json()['semantic_count'] == 2
        # 7 embeddings lisibles (le 8e est illisible) → 7 normes, pas 49
        assert calls["n"] == 7


# ── (d) Recherche sémantique : mêmes résultats ─────────────────────────


class TestSemanticSearchParity:

    def test_recherche_semantique_identique(self, client, make_token):
        conn = get_db()
        _seed_dataset(conn)
        conn.close()

        query_vec = [1.0, 0.1, 0.0, 0.0, 0.1, 0.0, 0.0, 0.0]
        rows = _semantic_rows()
        expected = _reference_semantic_search(rows, query_vec, 0.0)
        assert expected, "la référence doit trouver des résultats"

        with patch("embeddings.generate_embedding", return_value=query_vec):
            resp = client.get("/api/keywords?semantic=chat",
                              headers=_headers(make_token))
        assert resp.status_code == 200
        got = resp.get_json()

        assert [r['id'] for r in got] == [r['id'] for r in expected]
        assert [r['similarity'] for r in got] == [r['similarity'] for r in expected]
        # l'embedding n'est jamais renvoyé au client
        assert all('embedding' not in r for r in got)

    def test_recherche_semantique_avec_filtres_texte(self, client, make_token):
        conn = get_db()
        _seed_dataset(conn)
        conn.close()

        query_vec = [0.1, 1.0, 0.0, 0.0, 0.0, 0.2, 0.0, 0.0]
        rows = _semantic_rows()
        expected = _reference_semantic_search(
            rows, query_vec, 0.3, q_lower='voiture', neg_lower='auto')

        with patch("embeddings.generate_embedding", return_value=query_vec):
            resp = client.get(
                "/api/keywords?semantic=vehicule&min_confidence=0.3"
                "&q=voiture&q_neg=auto",
                headers=_headers(make_token))
        assert resp.status_code == 200
        got = resp.get_json()

        assert [r['id'] for r in got] == [r['id'] for r in expected]

    def test_recherche_semantique_embedding_illisible_ignore(self, client, make_token):
        """L'embedding illisible est ignoré sans casser la recherche."""
        conn = get_db()
        _seed_dataset(conn)
        conn.close()

        query_vec = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]
        with patch("embeddings.generate_embedding", return_value=query_vec):
            resp = client.get("/api/keywords?semantic=planete&min_confidence=0.5",
                              headers=_headers(make_token))
        assert resp.status_code == 200
        got = resp.get_json()
        assert len(got) == 1
        assert got[0]['keyword'] == "planète"
        assert got[0]['similarity'] == 1.0
