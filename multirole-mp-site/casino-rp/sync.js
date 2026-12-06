/*
 * Couche de synchronisation temps réel entre les appareils de la partie.
 *
 * Sans configuration Supabase, tout reste local : `Sync.actif` vaut false et
 * useEtatPartage se comporte exactement comme React.useState.
 */
(function () {
  const config = window.CONFIG_SUPABASE || {};
  const disponible =
    typeof supabase !== "undefined" && !!config.url && !!config.cle;

  const client = disponible
    ? supabase.createClient(config.url, config.cle)
    : null;

  // La base ne stocke pas les tableaux vides et peut renvoyer un objet indexé
  // à la place d'un tableau : on rétablit toujours un vrai tableau, sinon les
  // .map/.some du jeu plantent au premier chargement. Les entrées vides sont
  // écartées : une suppression laisse parfois un trou, et un joueur nul ferait
  // planter l'affichage du classement.
  const nonVide = (x) => x !== null && x !== undefined;

  /*
   * « Pas de ligne en base » et « une ligne dont la valeur est null » sont
   * deux choses différentes, et les confondre coûtait cher : remettre une
   * clé à null — reprendre après une pause, rendre le poste du bookmaker,
   * repartir à la course n°1 — n'arrivait jamais aux autres appareils, qui
   * prenaient le null pour une base encore vierge et gardaient leur vieille
   * copie. Un écran de salle restait donc en pause pendant que la soirée
   * repartait.
   *
   * D'où ce marqueur, qui ne désigne QUE l'absence de ligne.
   */
  const ABSENT = Symbol("absent");

  /*
   * Le null, emballé.
   *
   * La colonne « valeur » de la table etat est NOT NULL, et PostgREST
   * traduit le null de JavaScript en NULL SQL. Remettre une clé à null —
   * lever la pause, rendre le poste du bookmaker, annuler une course
   * préparée, retirer le fond des chèques — était donc refusé par la base.
   * L'écriture échouait dans la console, l'appareil qui l'avait demandée
   * se mettait à jour tout seul, et tous les autres gardaient l'ancienne
   * valeur : l'écran de la salle affichait « PARTIE EN PAUSE » pendant que
   * l'admin annonçait « Soirée en cours ».
   *
   * On écrit donc « false » à la place du null, et on le relit comme un
   * null. La base l'accepte — c'est un JSON valide, pas un NULL SQL.
   *
   * Pourquoi false, et pas un objet repère : false est FAUX en JavaScript.
   * Un écran resté sur l'ancienne version, qui ne sait rien de tout ceci,
   * lit « pause = false » et n'affiche aucune pause — exactement ce qu'il
   * faut. Un objet repère, lui, serait vrai, et cet écran-là afficherait
   * une pause perpétuelle. Il suffit donc de mettre à jour l'appareil qui
   * lève la pause ; les autres suivent sans rien faire.
   *
   * La contrepartie : une clé dont la valeur serait un vrai « false » se
   * relirait en null. Aucune des clés de la partie n'est un booléen nu —
   * ce sont des objets, des listes, des nombres ou du texte — et le jour
   * où il en faudrait un, il tiendra dans un objet comme les autres.
   */
  const emballer = (v) => (v === null || v === undefined ? false : v);
  const deballer = (v) =>
    v === false || (v && typeof v === "object" && v.__vide === true)
      ? null
      : v;

  const versTableau = (v) => {
    if (Array.isArray(v)) return v.filter(nonVide);
    if (v && typeof v === "object") return Object.values(v).filter(nonVide);
    return [];
  };

  const CHAMPS_TABLEAU_JOUEUR = [
    "deck",
    "historique",
    "codesUtilises",
    "avisBookmaker",
    "missionsFaites",
    "produitsAchetes",
    "penalitesSubies"
  ];

  const normaliserJoueur = (j) => {
    const propre = { ...j };
    CHAMPS_TABLEAU_JOUEUR.forEach((champ) => {
      propre[champ] = versTableau(propre[champ]);
    });
    return propre;
  };

  const normalisateurs = {
    joueurs: (v) =>
      versTableau(v)
        .map(normaliserJoueur)
        .sort((a, b) => (a.ordre || 0) - (b.ordre || 0)),
    desConfig: (v) =>
      versTableau(v).map((d) => ({ ...d, faces: versTableau(d.faces) })),
    configGlobale: (v) => ({
      ...v,
      raccourcisTactiles: versTableau(v && v.raccourcisTactiles)
    }),
    missions: versTableau,
    produits: versTableau,
    penalites: versTableau,
    cartesJeu: versTableau,
    // Les fioles d'herbes : une par course, donc une liste. Les parties
    // enregistrées avant n'en gardaient qu'une, sous forme d'objet — on la
    // relève telle quelle plutôt que de la perdre au chargement.
    herbesEnCours: (v) => {
      if (Array.isArray(v)) return v.filter(nonVide);
      if (v && typeof v === "object" && v.joueurId !== undefined) return [v];
      return [];
    },
    codesRegistre: versTableau,
    historiqueFiscal: versTableau,
    historiqueAffichage: versTableau,
    croupiers: versTableau,
    parisJoueurs: versTableau,
    parisCourse: versTableau,
    investissements: (v) =>
      versTableau(v).map((i) => ({
        ...i,
        investisseurs: versTableau(i && i.investisseurs)
      })),
    // Les réglages du bookmaker portent plusieurs listes : la base peut les
    // renvoyer indexées, il faut les rétablir en tableaux comme les autres.
    configBookmaker: (v) => ({
      ...v,
      seuilsPari: versTableau(v && v.seuilsPari),
      chevaux: versTableau(v && v.chevaux),
      protectionPertes: versTableau(v && v.protectionPertes),
      protectionGains: versTableau(v && v.protectionGains),
      projets: versTableau(v && v.projets).map((p) => ({
        ...p,
        gains: versTableau(p && p.gains)
      }))
    })
  };

  /*
   * File d'attente des écritures.
   *
   * Les actions partent dans l'ordre où elles ont été demandées, une seule à
   * la fois : la suivante attend que la précédente soit confirmée par la base.
   * Aucun délai n'est ajouté — la file se vide aussi vite que le réseau le
   * permet, et l'affichage local, lui, ne l'attend pas.
   */
  let chaine = Promise.resolve();
  let enCours = 0;

  const enfiler = (tache) => {
    enCours++;
    chaine = chaine
      .then(tache)
      .catch((e) => console.error("Synchronisation :", e))
      .then(() => {
        enCours--;
      });
    return chaine;
  };

  /*
   * Les écritures déjà en file, une par cible (« etat:configGlobale »,
   * « joueur:12 »…).
   *
   * Taper douze lettres dans un champ, c'était douze allers-retours mis
   * bout à bout, chacun portant l'objet entier : la file prenait plus d'une
   * seconde de retard sur les doigts. Une deuxième demande sur la même cible
   * ne s'ajoute donc plus à la file — elle remplace la valeur que la tâche
   * déjà en attente ira chercher au moment de partir. Un mot tapé d'un trait
   * ne fait plus qu'un aller-retour au début et un à la fin, et une action
   * isolée, elle, n'attend rien de plus qu'avant.
   *
   * La base de fusion, pour les joueurs, reste celle de la PREMIÈRE demande :
   * c'est d'elle que part le calcul de ce qui a changé.
   */
  const enAttenteParCible = {};

  const enfilerPourCible = (cible, valeur, base, executer) => {
    const dejaLa = enAttenteParCible[cible];
    if (dejaLa) {
      dejaLa.valeur = valeur;
      return;
    }
    const attente = { valeur, base };
    enAttenteParCible[cible] = attente;
    return enfiler(async () => {
      // Libérée au départ, pas à l'arrivée : ce qui change pendant que
      // l'écriture est en vol mérite son propre aller-retour.
      delete enAttenteParCible[cible];
      await executer(attente.valeur, attente.base);
    });
  };

  // Ce que nous venons d'envoyer, pour reconnaître notre propre écho.
  const envoyees = {};

  // Faut-il prévenir l'application de ce qui arrive par le canal ? Non si
  // c'est notre propre écriture qui nous revient — la reposer telle quelle
  // ferait sauter le curseur du champ en cours de saisie — et non si une
  // écriture à nous attend son tour sur la même cible : notre valeur est
  // alors la plus récente des deux.
  const echoDeNous = (cible, valeur) => {
    if (enAttenteParCible[cible]) return true;
    return envoyees[cible] === JSON.stringify(valeur);
  };

  // Applique sur la valeur de la base la modification faite localement,
  // plutôt que d'écraser avec notre copie. Deux appareils qui touchent le
  // même joueur en même temps voient ainsi leurs deux effets conservés.
  const fusionner = (distant, base, local) => {
    if (!distant) return local;
    const resultat = { ...distant };
    Object.keys(local).forEach((cle) => {
      const avant = base ? base[cle] : undefined;
      const apres = local[cle];
      if (JSON.stringify(avant) === JSON.stringify(apres)) return;

      if (typeof apres === "number" && typeof avant === "number") {
        // Montants : on rejoue l'écart, pas la valeur. Un débit de 100 et un
        // crédit de 500 simultanés donnent bien +400, et non l'un des deux.
        resultat[cle] = (Number(distant[cle]) || 0) + (apres - avant);
      } else if (Array.isArray(apres)) {
        const avantListe = Array.isArray(avant) ? avant : [];
        const distantListe = versTableau(distant[cle]);
        const identite = (x) =>
          x && typeof x === "object" ? x.id : JSON.stringify(x);
        const idsAvant = new Set(avantListe.map(identite));
        const idsApres = new Set(apres.map(identite));
        const ajoutes = apres.filter((x) => !idsAvant.has(identite(x)));
        const conserves = distantListe.filter(
          (x) => !(idsAvant.has(identite(x)) && !idsApres.has(identite(x)))
        );
        // L'historique se lit du plus récent au plus ancien : les nouvelles
        // lignes passent devant.
        resultat[cle] =
          cle === "historique"
            ? ajoutes.concat(conserves)
            : conserves.concat(
                ajoutes.filter(
                  (x) => !conserves.some((y) => identite(y) === identite(x))
                )
              );
      } else {
        resultat[cle] = apres;
      }
    });
    return resultat;
  };

  // -------------------------------------------------------------------
  // Abonnements. La base pousse les changements, on les redistribue aux
  // écrans intéressés. Chaque clé garde sa dernière valeur connue, pour
  // pouvoir la servir immédiatement à un nouvel abonné.
  // -------------------------------------------------------------------
  const abonnes = {}; // cle -> [rappel]
  const dernieres = {}; // cle -> valeur
  let joueursParId = {}; // id -> { donnees, version }
  let canal = null;

  const prevenir = (cle) => {
    (abonnes[cle] || []).forEach((r) => r(dernieres[cle]));
  };

  const listeJoueurs = () => Object.values(joueursParId).map((l) => l.donnees);

  const rafraichirJoueurs = async () => {
    const { data, error } = await client.from("joueurs").select("*");
    if (error) return console.error("Lecture des joueurs :", error);
    joueursParId = {};
    (data || []).forEach((l) => {
      joueursParId[l.id] = { donnees: l.donnees, version: l.version };
    });
    dernieres.joueurs = listeJoueurs();
    prevenir("joueurs");
  };

  const rafraichirEtat = async (cle) => {
    const { data, error } = await client
      .from("etat")
      .select("valeur")
      .eq("cle", cle)
      .maybeSingle();
    if (error) return console.error("Lecture de " + cle + " :", error);
    dernieres[cle] = data ? deballer(data.valeur) : ABSENT;
    prevenir(cle);
  };

  const ouvrirCanal = () => {
    if (canal) return;
    canal = client
      .channel("partie")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "etat" },
        (msg) => {
          const ligne = msg.eventType === "DELETE" ? msg.old : msg.new;
          if (!ligne || !ligne.cle) return;
          // Une ligne supprimée, c'est une absence ; une ligne dont la
          // valeur est null, c'est bien un null qu'il faut appliquer.
          const valeur =
            msg.eventType === "DELETE" ? ABSENT : deballer(msg.new.valeur);
          dernieres[ligne.cle] = valeur;
          if (echoDeNous("etat:" + ligne.cle, valeur)) return;
          prevenir(ligne.cle);
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "joueurs" },
        (msg) => {
          let cible = null;
          if (msg.eventType === "DELETE") {
            if (msg.old && msg.old.id) delete joueursParId[msg.old.id];
          } else {
            cible = "joueur:" + msg.new.id;
            joueursParId[msg.new.id] = {
              donnees: msg.new.donnees,
              version: msg.new.version
            };
          }
          dernieres.joueurs = listeJoueurs();
          // La version, elle, est toujours retenue — c'est elle qui permet
          // à l'écriture suivante de se poser au bon endroit. Seul le
          // rafraîchissement de l'écran est sauté.
          if (cible && echoDeNous(cible, msg.new.donnees)) return;
          prevenir("joueurs");
        }
      )
      .subscribe((statut) => {
        // À la connexion comme à chaque reconnexion, on relit tout : un
        // appareil qui a perdu le réseau quelques minutes doit rattraper ce
        // qui s'est passé pendant son absence.
        if (statut === "SUBSCRIBED") {
          rafraichirJoueurs();
          Object.keys(abonnes)
            .filter((c) => c !== "joueurs")
            .forEach(rafraichirEtat);
        }
      });
  };

  // Écrit un joueur en rejouant notre modification sur la version courante.
  // Si quelqu'un a écrit entre-temps, la mise à jour ne touche aucune ligne :
  // on relit et on recommence.
  const ecrireJoueur = async (id, base, valeur, essai = 0) => {
    const connu = joueursParId[id];

    if (!connu) {
      const { error } = await client
        .from("joueurs")
        .insert({ id, donnees: valeur, version: 0 });
      if (error && error.code === "23505" && essai < 5) {
        // Créé par un autre appareil entre-temps : on repasse en modification.
        await rafraichirJoueurs();
        return ecrireJoueur(id, base, valeur, essai + 1);
      }
      if (error) throw error;
      joueursParId[id] = { donnees: valeur, version: 0 };
      return;
    }

    const fusionne = fusionner(connu.donnees, base, valeur);
    const { data, error } = await client
      .from("joueurs")
      .update({
        donnees: fusionne,
        version: connu.version + 1,
        modifie_le: new Date().toISOString()
      })
      .eq("id", id)
      .eq("version", connu.version)
      .select();

    if (error) throw error;
    if ((!data || data.length === 0) && essai < 5) {
      // Version dépassée : quelqu'un a écrit avant nous, on rejoue dessus.
      await rafraichirJoueurs();
      return ecrireJoueur(id, base, valeur, essai + 1);
    }
    if (data && data[0]) {
      joueursParId[id] = { donnees: data[0].donnees, version: data[0].version };
    }
  };

  const Sync = {
    actif: disponible,

    // Nombre d'écritures encore en attente, pour l'affichage.
    enAttente: () => enCours,

    ecouter(cle, rappel) {
      if (!disponible) return () => {};
      abonnes[cle] = (abonnes[cle] || []).concat(rappel);
      ouvrirCanal();
      if (cle in dernieres) rappel(dernieres[cle]);
      else if (cle === "joueurs") rafraichirJoueurs();
      else rafraichirEtat(cle);
      return () => {
        abonnes[cle] = (abonnes[cle] || []).filter((r) => r !== rappel);
      };
    },

    ecrire(cle, valeur) {
      if (!disponible) return;
      if (cle === "joueurs") return Sync.ecrireJoueurs([], valeur);
      enfilerPourCible("etat:" + cle, valeur, null, async (v) => {
        // L'écho se reconnaît sur la valeur telle que l'application la
        // voit, donc déballée : c'est celle que le canal nous rendra.
        envoyees["etat:" + cle] = JSON.stringify(v === undefined ? null : v);
        const { error } = await client
          .from("etat")
          .upsert(
            {
              cle,
              valeur: emballer(v),
              modifie_le: new Date().toISOString()
            },
            { onConflict: "cle" }
          );
        if (error) throw error;
      });
    },

    // N'écrit que les joueurs réellement modifiés, un par un. Sans ça, le
    // croupier qui débite Steph écraserait le panier que le banquier vient de
    // valider pour Alex, puisque les deux enverraient la liste entière.
    ecrireJoueurs(avant, apres) {
      if (!disponible) return;
      const baseParId = {};
      avant.forEach((j, i) => {
        baseParId[j.id] = { ...j, ordre: i };
      });

      apres.forEach((j, i) => {
        const valeur = { ...j, ordre: i };
        const base = baseParId[j.id];
        if (base && JSON.stringify(base) === JSON.stringify(valeur)) return;
        enfilerPourCible("joueur:" + j.id, valeur, base, (v, b) => {
          envoyees["joueur:" + j.id] = JSON.stringify(v);
          return ecrireJoueur(j.id, b, v);
        });
      });

      // Un joueur retiré de la liste doit aussi disparaître de la base.
      const idsApres = new Set(apres.map((j) => j.id));
      avant.forEach((j) => {
        if (!idsApres.has(j.id)) {
          enfiler(async () => {
            const { error } = await client
              .from("joueurs")
              .delete()
              .eq("id", j.id);
            if (error) throw error;
            delete joueursParId[j.id];
          });
        }
      });
    },

    // L'animation du dé doit se jouer sur l'écran de la salle, pas seulement
    // sur le téléphone du lanceur : on la diffuse comme un événement.
    diffuser(evenement) {
      if (!disponible) return;
      // L'horodatage est fixé une fois : les autres appareils s'en servent
      // pour ignorer un tirage déjà vu, il ne doit pas bouger d'un essai à
      // l'autre.
      const valeur = { ...evenement, ts: Date.now() };
      // Un tirage perdu ne laisse aucune trace : personne ne voit
      // l'animation, et rien ne signale l'absence. Sur un réseau capricieux
      // on réessaie donc avant d'abandonner, au lieu d'écrire une seule fois.
      enfiler(async () => {
        let dernierEchec;
        for (let essai = 0; essai < 3; essai++) {
          const { error } = await client
            .from("etat")
            .upsert(
              { cle: "evenement", valeur, modifie_le: new Date().toISOString() },
              { onConflict: "cle" }
            );
          if (!error) return;
          dernierEchec = error;
          await new Promise((r) => setTimeout(r, 400 * (essai + 1)));
        }
        throw dernierEchec;
      });
    },

    // Exposée pour pouvoir vérifier la politique de fusion indépendamment du
    // réseau : c'est elle qui décide du sort de deux modifications
    // concurrentes sur un même joueur.
    fusionner,

    // Le marqueur d'absence, pour que le hook sache faire la différence.
    ABSENT,

    normaliser(cle, brut) {
      const f = normalisateurs[cle];
      return f ? f(brut) : brut;
    }
  };

  window.Sync = Sync;

  /*
   * Remplaçant direct de React.useState pour les données partagées.
   * Même signature, donc tous les setJoueurs(prev => ...) existants
   * continuent de fonctionner sans être modifiés.
   */
  window.useEtatPartage = function (cle, valeurInitiale) {
    const [valeur, poser] = React.useState(valeurInitiale);
    const ref = React.useRef(valeur);
    ref.current = valeur;
    const dejaSeme = React.useRef(false);

    React.useEffect(() => {
      if (!Sync.actif) return;
      return Sync.ecouter(cle, (brut) => {
        // Une liste vide est une VALEUR, pas une absence : c'est le résultat
        // d'une remise à zéro. La confondre avec une base vierge faisait que
        // l'effacement ne se propageait pas — chaque appareil gardait sa
        // vieille copie, et les données réapparaissaient. Seule une clé
        // absente signale une base encore vierge.
        const absent = brut === Sync.ABSENT || brut === undefined;
        if (absent) {
          // Base vide : le premier appareil connecté y dépose l'état initial.
          if (!dejaSeme.current) {
            dejaSeme.current = true;
            Sync.ecrire(cle, ref.current);
          }
          return;
        }
        dejaSeme.current = true;
        const propre = Sync.normaliser(cle, brut);
        // Rien de neuf : un rendu de plus ne ferait que clignoter.
        if (JSON.stringify(propre) === JSON.stringify(ref.current)) return;
        ref.current = propre;
        poser(propre);
      });
    }, []);

    const majValeur = React.useCallback((maj) => {
      const avant = ref.current;
      const apres = typeof maj === "function" ? maj(avant) : maj;
      ref.current = apres;
      poser(apres);
      if (!Sync.actif) return;
      if (cle === "joueurs") Sync.ecrireJoueurs(avant, apres);
      else Sync.ecrire(cle, apres);
    }, []);

    return [valeur, majValeur];
  };
})();
