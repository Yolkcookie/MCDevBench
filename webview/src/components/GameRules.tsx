import React, { useEffect, useState } from 'react';
import { I18nText } from '../i18n';
import { EXPERIMENT_DEFAULT_VALUES } from '../hooks/useExperimentDefaults';
import { usePersistedBoolean } from '../hooks/usePersistedBoolean';
import { McdevData, McdevGameRules } from '../types';

interface Props {
  t: I18nText;
  data: McdevData;
  onDataChange: (field: string, value: any) => void;
  onGameRuleChange: (field: keyof McdevGameRules, value: boolean | number) => void;
  onExperimentChange: (field: string, checked: boolean) => void;
  markInitialized?: (componentId: string) => void;
}

const TOP_LEVEL_DEFAULTS: Partial<McdevData> = {
  enable_cheats: true,
  keep_inventory: true,
  do_daylight_cycle: true,
  do_weather_cycle: true,
};

export const EXTENDED_RULE_DEFAULTS: Required<McdevGameRules> = {
  bonus_chest: false,
  start_with_map: false,
  do_fire_tick: true,
  do_tile_drops: true,
  do_entity_drops: true,
  tnt_explodes: true,
  tnt_explosion_drop_decay: false,
  respawn_blocks_explode: true,
  do_mob_spawning: true,
  do_mob_loot: true,
  mob_griefing: true,
  do_insomnia: true,
  projectiles_can_break_blocks: true,
  pvp: true,
  natural_regeneration: true,
  do_immediate_respawn: false,
  fall_damage: true,
  fire_damage: true,
  drowning_damage: true,
  freeze_damage: true,
  recipes_unlock: true,
  do_limited_crafting: false,
  show_coordinates: true,
  show_days_played: false,
  show_death_messages: true,
  show_recipe_messages: true,
  show_tags: true,
  show_border_effect: true,
  locator_bar: true,
  command_blocks_enabled: true,
  command_block_output: true,
  send_command_feedback: true,
  random_tick_speed: 1,
  spawn_radius: 10,
  players_sleeping_percentage: 100,
  max_command_chain_length: 65535,
  function_command_limit: 10000,
};

type RequiredRules = Required<McdevGameRules>;

type BooleanRuleKey = {
  [K in keyof RequiredRules]: RequiredRules[K] extends boolean ? K : never;
}[keyof RequiredRules];

type NumericRuleKey = {
  [K in keyof RequiredRules]: RequiredRules[K] extends number ? K : never;
}[keyof RequiredRules];

export const GameRules: React.FC<Props> = ({
  t,
  data,
  onDataChange,
  onGameRuleChange,
  onExperimentChange,
}) => {
  const [expanded, setExpanded] = usePersistedBoolean('section.worldRules', false);
  const [numericDrafts, setNumericDrafts] = useState<Partial<Record<NumericRuleKey, string>>>({});

  useEffect(() => {
    setNumericDrafts({});
  }, [data.game_rules]);

  const renderExtendedBooleanRule = (key: BooleanRuleKey, label: string) => {
    const checked = (data.game_rules?.[key] as boolean | undefined) ?? (EXTENDED_RULE_DEFAULTS[key] as boolean);
    const id = `gr_${key}`;
    return (
      <div className="checkbox-group" key={key}>
        <input
          type="checkbox"
          id={id}
          checked={checked}
          onChange={(e) => onGameRuleChange(key, e.target.checked)}
        />
        <label htmlFor={id} title={label}>
          {label}
        </label>
      </div>
    );
  };

  const renderNumericRule = (
    key: NumericRuleKey,
    label: string,
    min: number,
    max: number,
  ) => {
    const currentVal = (data.game_rules?.[key] as number | undefined) ?? (EXTENDED_RULE_DEFAULTS[key] as number);
    const draft = numericDrafts[key] !== undefined ? numericDrafts[key]! : String(currentVal);
    const id = `gr_${key}`;
    return (
      <div className="control-group" key={key}>
        <label htmlFor={id}>{label}</label>
        <input
          type="number"
          id={id}
          min={min}
          max={max}
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            setNumericDrafts((prev) => ({ ...prev, [key]: raw }));
            if (raw.trim() === '') {
              return;
            }
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isNaN(parsed)) {
              const clamped = Math.max(min, Math.min(max, parsed));
              onGameRuleChange(key, clamped);
            }
          }}
          onBlur={() => {
            const raw = (numericDrafts[key] ?? String(currentVal)).trim();
            const parsed = Number.parseInt(raw, 10);
            const finalVal = Number.isNaN(parsed)
              ? (EXTENDED_RULE_DEFAULTS[key] as number)
              : Math.max(min, Math.min(max, parsed));
            setNumericDrafts((prev) => {
              const next = { ...prev };
              delete next[key];
              return next;
            });
            if (finalVal !== currentVal) {
              onGameRuleChange(key, finalVal);
            }
          }}
        />
      </div>
    );
  };

  return (
    <div className={`section ${expanded ? '' : 'collapsed'}`}>
      <div
        className="section-header"
        onClick={() => setExpanded(!expanded)}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded(!expanded);
          }
        }}
      >
        <span className="section-title">
          <span className="codicon codicon-law"></span>
          {t.gameRules}
        </span>
        <span className="codicon codicon-chevron-right section-chevron"></span>
      </div>

      <div className="collapsible-content">
        <div className="game-rules-group-title">{t.experimentOptions}</div>
        <div className="checkbox-grid">
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="exp_data_driven_biomes"
              checked={data.experiment_options?.data_driven_biomes ?? EXPERIMENT_DEFAULT_VALUES.data_driven_biomes}
              onChange={(e) => onExperimentChange('data_driven_biomes', e.target.checked)}
            />
            <label htmlFor="exp_data_driven_biomes" title={t.dataDrivenBiomes}>
              {t.dataDrivenBiomes}
            </label>
          </div>
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="exp_upcoming_creator_features"
              checked={data.experiment_options?.upcoming_creator_features ?? EXPERIMENT_DEFAULT_VALUES.upcoming_creator_features}
              onChange={(e) => onExperimentChange('upcoming_creator_features', e.target.checked)}
            />
            <label htmlFor="exp_upcoming_creator_features" title={t.upcomingCreatorFeatures}>
              {t.upcomingCreatorFeatures}
            </label>
          </div>
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="exp_experimental_creator_cameras"
              checked={data.experiment_options?.experimental_creator_cameras ?? EXPERIMENT_DEFAULT_VALUES.experimental_creator_cameras}
              onChange={(e) => onExperimentChange('experimental_creator_cameras', e.target.checked)}
            />
            <label htmlFor="exp_experimental_creator_cameras" title={t.experimentalCreatorCameras}>
              {t.experimentalCreatorCameras}
            </label>
          </div>
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="exp_gametest"
              checked={data.experiment_options?.gametest ?? EXPERIMENT_DEFAULT_VALUES.gametest}
              onChange={(e) => onExperimentChange('gametest', e.target.checked)}
            />
            <label htmlFor="exp_gametest" title={t.betaApi}>
              {t.betaApi}
            </label>
          </div>
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="exp_deferred_technical_preview"
              checked={data.experiment_options?.deferred_technical_preview ?? EXPERIMENT_DEFAULT_VALUES.deferred_technical_preview}
              onChange={(e) => onExperimentChange('deferred_technical_preview', e.target.checked)}
            />
            <label htmlFor="exp_deferred_technical_preview" title={t.deferredTechnicalPreview}>
              {t.deferredTechnicalPreview}
            </label>
          </div>
        </div>

        <div className="game-rules-group-title">{t.gameRulesEnvironment}</div>
        <div className="checkbox-grid">
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="enable_cheats"
              checked={data.enable_cheats ?? TOP_LEVEL_DEFAULTS.enable_cheats ?? true}
              onChange={(e) => onDataChange('enable_cheats', e.target.checked)}
            />
            <label htmlFor="enable_cheats" title={t.enableCheats}>
              {t.enableCheats}
            </label>
          </div>

          <div className="checkbox-group">
            <input
              type="checkbox"
              id="keep_inventory"
              checked={data.keep_inventory ?? TOP_LEVEL_DEFAULTS.keep_inventory ?? true}
              onChange={(e) => onDataChange('keep_inventory', e.target.checked)}
            />
            <label htmlFor="keep_inventory" title={t.keepInventory}>
              {t.keepInventory}
            </label>
          </div>

          <div className="checkbox-group">
            <input
              type="checkbox"
              id="do_daylight_cycle"
              checked={data.do_daylight_cycle ?? TOP_LEVEL_DEFAULTS.do_daylight_cycle ?? true}
              onChange={(e) => onDataChange('do_daylight_cycle', e.target.checked)}
            />
            <label htmlFor="do_daylight_cycle" title={t.doDaylightCycle}>
              {t.doDaylightCycle}
            </label>
          </div>

          <div className="checkbox-group">
            <input
              type="checkbox"
              id="do_weather_cycle"
              checked={data.do_weather_cycle ?? TOP_LEVEL_DEFAULTS.do_weather_cycle ?? true}
              onChange={(e) => onDataChange('do_weather_cycle', e.target.checked)}
            />
            <label htmlFor="do_weather_cycle" title={t.doWeatherCycle}>
              {t.doWeatherCycle}
            </label>
          </div>

          {renderExtendedBooleanRule('bonus_chest', t.bonusChest)}
          {renderExtendedBooleanRule('start_with_map', t.startWithMap)}
          {renderExtendedBooleanRule('do_fire_tick', t.doFireTick)}
          {renderExtendedBooleanRule('do_tile_drops', t.doTileDrops)}
          {renderExtendedBooleanRule('do_entity_drops', t.doEntityDrops)}
          {renderExtendedBooleanRule('tnt_explodes', t.tntExplodes)}
          {renderExtendedBooleanRule('tnt_explosion_drop_decay', t.tntExplosionDropDecay)}
          {renderExtendedBooleanRule('respawn_blocks_explode', t.respawnBlocksExplode)}
        </div>

        <div className="game-rules-group-title">{t.gameRulesMobs}</div>
        <div className="checkbox-grid">
          {renderExtendedBooleanRule('do_mob_spawning', t.doMobSpawning)}
          {renderExtendedBooleanRule('do_mob_loot', t.doMobLoot)}
          {renderExtendedBooleanRule('mob_griefing', t.mobGriefing)}
          {renderExtendedBooleanRule('do_insomnia', t.doInsomnia)}
          {renderExtendedBooleanRule('projectiles_can_break_blocks', t.projectilesCanBreakBlocks)}
        </div>

        <div className="game-rules-group-title">{t.gameRulesPlayer}</div>
        <div className="checkbox-grid">
          {renderExtendedBooleanRule('pvp', t.pvp)}
          {renderExtendedBooleanRule('natural_regeneration', t.naturalRegeneration)}
          {renderExtendedBooleanRule('do_immediate_respawn', t.doImmediateRespawn)}
          {renderExtendedBooleanRule('fall_damage', t.fallDamage)}
          {renderExtendedBooleanRule('fire_damage', t.fireDamage)}
          {renderExtendedBooleanRule('drowning_damage', t.drowningDamage)}
          {renderExtendedBooleanRule('freeze_damage', t.freezeDamage)}
          {renderExtendedBooleanRule('recipes_unlock', t.recipesUnlock)}
          {renderExtendedBooleanRule('do_limited_crafting', t.doLimitedCrafting)}
        </div>

        <div className="game-rules-group-title">{t.gameRulesInterface}</div>
        <div className="checkbox-grid">
          {renderExtendedBooleanRule('show_coordinates', t.showCoordinates)}
          {renderExtendedBooleanRule('show_days_played', t.showDaysPlayed)}
          {renderExtendedBooleanRule('show_death_messages', t.showDeathMessages)}
          {renderExtendedBooleanRule('show_recipe_messages', t.showRecipeMessages)}
          {renderExtendedBooleanRule('show_tags', t.showTags)}
          {renderExtendedBooleanRule('show_border_effect', t.showBorderEffect)}
          {renderExtendedBooleanRule('locator_bar', t.locatorBar)}
          {renderExtendedBooleanRule('command_blocks_enabled', t.commandBlocksEnabled)}
          {renderExtendedBooleanRule('command_block_output', t.commandBlockOutput)}
          {renderExtendedBooleanRule('send_command_feedback', t.sendCommandFeedback)}
        </div>

        <div className="game-rules-group-title">{t.gameRulesNumeric}</div>
        <div className="game-rules-numeric-grid">
          {renderNumericRule('random_tick_speed', t.randomTickSpeed, 0, 4096)}
          {renderNumericRule('spawn_radius', t.spawnRadius, 0, 128)}
          {renderNumericRule('players_sleeping_percentage', t.playersSleepingPercentage, 0, 100)}
          {renderNumericRule('max_command_chain_length', t.maxCommandChainLength, 0, 2147483647)}
          {renderNumericRule('function_command_limit', t.functionCommandLimit, 0, 2147483647)}
        </div>
      </div>
    </div>
  );
};
