// Edits models of this project in Lowpo and brings the change back: copy this file into any folder called "Editor"
// below Assets. See README.md next to that folder in the Lowpo repository. Nothing here runs in builds.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEditor.AssetImporters;
using UnityEngine;
using Debug = UnityEngine.Debug;

namespace Lowpo.EditorTools
{
    /// <summary>"Open in Lowpo" for model assets, and their reimport as soon as Lowpo has saved them.</summary>
    [InitializeOnLoad]
    public static class LowpoBridge
    {
        const string ExecutableKey = "Lowpo.Executable";
        const string MenuPath = "Assets/Open in Lowpo";
        const double PollSeconds = 1.0;

        static readonly string[] ModelExtensions = { ".fbx", ".obj", ".glb", ".gltf" };

        static LowpoBridge()
        {
            EditorApplication.update += Poll;
        }

        [MenuItem(MenuPath, true)]
        static bool CanOpen() => SelectedModels().Any();

        [MenuItem(MenuPath, false, 19)]
        static void OpenSelected() => Open(SelectedModels().ToArray());

        [MenuItem("Tools/Lowpo/Choose Lowpo Program...")]
        static void ChooseExecutable() => AskForExecutable();

        static IEnumerable<string> SelectedModels() =>
            Selection.assetGUIDs.Select(AssetDatabase.GUIDToAssetPath).Where(CanEdit);

        static bool CanEdit(string path)
        {
            string extension = Path.GetExtension(path).ToLowerInvariant();
            return extension == ".lowpo" || ModelExtensions.Contains(extension);
        }

        /// <summary>Opens assets ("Assets/Models/House.fbx") in Lowpo; a running Lowpo gets them as further tabs.</summary>
        public static bool Open(params string[] assetPaths)
        {
            string executable = FindExecutable() ?? AskForExecutable();
            if (executable == null) return false;
            foreach (string assetPath in assetPaths)
            {
                if (assetPath.StartsWith("Packages/"))
                {
                    Debug.LogWarning($"Lowpo: {assetPath} belongs to a package and cannot be changed.");
                    continue;
                }
                string file = Path.GetFullPath(assetPath);
                Process.Start(new ProcessStartInfo(executable, $"\"{file}\"") { UseShellExecute = false });
                // A project (.lowpo) writes the model of the same name.
                foreach (string model in ModelExtensions.Select(extension => Path.ChangeExtension(assetPath, extension)))
                {
                    if (File.Exists(model)) Watch(model);
                }
            }
            return true;
        }

        /// <summary>Reimports the asset whenever its file changes, until the editor is closed.</summary>
        public static void Watch(string assetPath)
        {
            List<LowpoWatchList.Entry> files = LowpoWatchList.instance.files;
            files.RemoveAll(entry => entry.path == assetPath);
            long time = File.GetLastWriteTimeUtc(assetPath).Ticks;
            files.Add(new LowpoWatchList.Entry { path = assetPath, imported = time, seen = time });
        }

        static void Poll()
        {
            LowpoWatchList list = LowpoWatchList.instance;
            if (list.files.Count == 0 || EditorApplication.timeSinceStartup < list.nextPoll) return;
            list.nextPoll = EditorApplication.timeSinceStartup + PollSeconds;
            // An import would interrupt these; the change is still there afterwards.
            if (EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            ImportChanged();
        }

        /// <summary>One look at the watched files. Imports those that changed and kept still since the last look.</summary>
        public static int ImportChanged()
        {
            var ready = new List<string>();
            foreach (LowpoWatchList.Entry entry in LowpoWatchList.instance.files)
            {
                if (!File.Exists(entry.path)) continue;
                long time = File.GetLastWriteTimeUtc(entry.path).Ticks;
                if (time != entry.imported && time == entry.seen)
                {
                    entry.imported = time;
                    ready.Add(entry.path);
                }
                entry.seen = time;
            }
            if (ready.Count == 0) return 0;
            // Not only the model: its textures lie next to it.
            AssetDatabase.Refresh();
            Debug.Log($"Lowpo: imported {string.Join(", ", ready)}");
            return ready.Count;
        }

        static string FindExecutable()
        {
            string chosen = EditorPrefs.GetString(ExecutableKey, "");
            if (IsProgram(chosen)) return chosen;
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string programs = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string[] candidates =
            {
                Path.Combine(local, "Lowpo", "lowpo.exe"),
                Path.Combine(programs, "Lowpo", "lowpo.exe"),
                "/Applications/Lowpo.app/Contents/MacOS/lowpo",
                "/usr/bin/lowpo",
            };
            return candidates.FirstOrDefault(IsProgram);
        }

        static bool IsProgram(string path) => !string.IsNullOrEmpty(path) && File.Exists(path);

        static string AskForExecutable()
        {
            if (Application.isBatchMode) return null;
            string path = EditorUtility.OpenFilePanel("Where is Lowpo?", "", Application.platform == RuntimePlatform.WindowsEditor ? "exe" : "");
            if (path.EndsWith(".app")) path = Path.Combine(path, "Contents", "MacOS", "lowpo");
            if (!IsProgram(path)) return null;
            EditorPrefs.SetString(ExecutableKey, path);
            return path;
        }
    }

    /// <summary>The files that were opened in Lowpo. Survives script reloads, not a restart of the editor.</summary>
    class LowpoWatchList : ScriptableSingleton<LowpoWatchList>
    {
        [Serializable]
        public class Entry
        {
            public string path;
            /// <summary>Write time of the version that was imported last.</summary>
            public long imported;
            /// <summary>Write time at the last look: a file is imported once it has stopped changing.</summary>
            public long seen;
        }

        public List<Entry> files = new List<Entry>();
        [NonSerialized] public double nextPoll;
    }

    /// <summary>
    /// For models that Lowpo wrote; those of other programs are left alone. Collision meshes become colliders:
    /// "House_COL" with its exact shape, "UCX_House" convex. Materials get the values they have in Lowpo, of which the
    /// importer drops some (metallic, the colour of textured materials, alpha cutout). LODs need nothing: Unity itself
    /// makes a LODGroup of "House_LOD0", "House_LOD1", ...
    /// </summary>
    public class LowpoModelPostprocessor : AssetPostprocessor
    {
        const int HeaderBytes = 4096;

        // Counts up when the result for the same file changes, so that Unity imports the models again.
        public override uint GetVersion() => 1;

        // After the material importers of the render pipelines (-980 and later).
        public override int GetPostprocessOrder() => 100;

        void OnPostprocessModel(GameObject model)
        {
            if (!WrittenByLowpo(assetPath)) return;
            foreach (MeshFilter filter in model.GetComponentsInChildren<MeshFilter>(true))
            {
                bool convex = filter.name.StartsWith("UCX_", StringComparison.OrdinalIgnoreCase);
                if (!convex && !IsCollisionName(filter.name)) continue;
                var collider = filter.gameObject.AddComponent<MeshCollider>();
                collider.convex = convex;
                collider.sharedMesh = filter.sharedMesh;
                if (filter.TryGetComponent(out MeshRenderer renderer)) UnityEngine.Object.DestroyImmediate(renderer);
                UnityEngine.Object.DestroyImmediate(filter);
            }
        }

        /// <summary>"House_COL" or "House_COL_2".</summary>
        static bool IsCollisionName(string name)
        {
            int at = name.LastIndexOf("_COL", StringComparison.Ordinal);
            if (at < 1) return false;
            string rest = name.Substring(at + 4);
            return rest.Length == 0 || (rest[0] == '_' && rest.Length > 1 && rest.Skip(1).All(char.IsDigit));
        }

        static bool WrittenByLowpo(string path)
        {
            if (!path.EndsWith(".fbx", StringComparison.OrdinalIgnoreCase)) return false;
            using FileStream file = File.OpenRead(path);
            var header = new byte[HeaderBytes];
            int length = file.Read(header, 0, header.Length);
            return Encoding.ASCII.GetString(header, 0, length).Contains("Lowpo");
        }

        /// <summary>What Lowpo notes in the property "lowpo" of a material. Missing values have these defaults.</summary>
        [Serializable]
        class Values
        {
            public bool noMaterial;
            public string baseColor = "#ffffff";
            public float metallic;
            public float roughness = 1;
            public string emissive = "#000000";
            public float emissiveStrength = 1;
            public float normalScale = 1;
            public string alphaMode = "opaque";
            public float opacity = 1;
            public float alphaCutoff = 0.5f;
        }

        void OnPreprocessMaterialDescription(MaterialDescription description, Material material, AnimationClip[] clips)
        {
            if (!description.TryGetProperty("lowpo", out string json) || string.IsNullOrEmpty(json)) return;
            // Lit of URP and HDRP; the built-in pipeline keeps what its importer made.
            if (!material.HasProperty("_BaseColor") || !material.HasProperty("_Smoothness")) return;
            Values values = JsonUtility.FromJson<Values>(json);
            if (values.noMaterial) return;

            if (ColorUtility.TryParseHtmlString(values.baseColor, out Color baseColor))
            {
                baseColor.a = values.alphaMode == "opaque" ? 1 : values.opacity;
                material.SetColor("_BaseColor", baseColor);
            }
            material.SetFloat("_Metallic", values.metallic);
            material.SetFloat("_Smoothness", 1 - values.roughness);
            if (material.HasProperty("_BumpScale")) material.SetFloat("_BumpScale", values.normalScale);
            if (material.HasProperty("_EmissionColor") && ColorUtility.TryParseHtmlString(values.emissive, out Color emissive))
            {
                // An HDR colour: linear light, may be brighter than 1.
                Color light = emissive.linear * values.emissiveStrength;
                light.a = 1;
                material.SetColor("_EmissionColor", light);
                if (light.maxColorComponent > 0) material.EnableKeyword("_EMISSION");
                else material.DisableKeyword("_EMISSION");
            }
            if (values.alphaMode == "mask" && material.HasProperty("_AlphaClip"))
            {
                material.SetFloat("_AlphaClip", 1);
                material.SetFloat("_Cutoff", values.alphaCutoff);
                material.EnableKeyword("_ALPHATEST_ON");
                material.SetOverrideTag("RenderType", "TransparentCutout");
                material.renderQueue = (int)UnityEngine.Rendering.RenderQueue.AlphaTest;
            }
        }
    }
}
