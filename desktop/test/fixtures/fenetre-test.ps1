# Fenetre de test des pilotes Windows de Stella : un champ, un bouton, rien d autre.
# Le bouton Valider recopie le champ dans le titre (verifiable par UI Automation).
param([string]$Titre = 'STELLA test pilotes')
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = $Titre
$form.Width = 420; $form.Height = 180
$form.StartPosition = 'Manual'; $form.Left = 40; $form.Top = 40
$champ = New-Object System.Windows.Forms.TextBox
$champ.Name = 'Champ'; $champ.AccessibleName = 'Champ STELLA'; $champ.Text = 'avant'
$champ.Left = 20; $champ.Top = 20; $champ.Width = 360
$bouton = New-Object System.Windows.Forms.Button
$bouton.Text = 'Valider'; $bouton.AccessibleName = 'Valider'
$bouton.Left = 20; $bouton.Top = 60; $bouton.Width = 120
$bouton.Add_Click({ $form.Text = "$Titre - valide : " + $champ.Text })
$form.Controls.Add($champ); $form.Controls.Add($bouton)
[void]$form.ShowDialog()
